import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { connect } from "node:net";
import { z } from "zod";
import { type Git, sameAsBlob } from "./git.ts";
import { type Call, flood, freePort, type Reply, send, sendInHalves, Stub } from "./http.ts";
import { launch, refuseInstall, type Running } from "./launch.ts";
import { hashFile, hashOf, type Ledger } from "./ledger.ts";
import { isTest, UserError } from "./project.ts";
import { sandboxed } from "./process.ts";
import { copyTree } from "./prove.ts";

/*
 * Starts the application from a clean copy and does to it what production will do. The agent says how to start it and
 * which requests are normal; everything after that is decided here. "Unknown" is an answer: a check that could not run
 * is never a pass, and nothing counts before the application has worked once.
 */

const command = z.array(z.string().max(500)).min(1).max(40);
const callSchema = z.object({
  name: z.string().min(1).max(80).describe("What it does, for example create invoice"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/").max(1000).describe("May hold {name} of a saved value"),
  headers: z.record(z.string(), z.string().max(2000)).optional(),
  body: z.unknown().optional().describe("JSON body. Strings may hold {name} of a saved value"),
  raw_body: z.string().max(10_000).optional().describe("Instead of body, for anything that is not JSON, such as an upload"),
  status: z.number().int().min(100).max(599).describe("The status a correct answer has"),
  save: z.record(z.string().regex(/^\w{1,40}$/), z.string().max(200)).optional().describe('Values for later requests, from the JSON answer: {"id": "data.id"}'),
  only_once: z.boolean().optional().describe("Doing it twice would do harm, such as a payment"),
  calls_service: z.boolean().optional().describe("It needs another service, and its answer depends on what that service says"),
});
export const recipeSchema = z.object({
  build: z.array(command).max(5).optional().describe('Commands that build it, such as [["npm", "run", "build"]]. Packages have to be installed already'),
  migrate: command.optional().describe("Command that brings an empty database up to date"),
  seed: command.optional().describe("Command that puts test users or data in the migrated database, when requests cannot create them. It runs in the copy, so python -c or node -e with the project's own modules works"),
  start: command.describe('The program itself, as the container would start it: ["node", "src/server.js"], not npm start'),
  env: z.record(z.string().regex(/^\w{1,100}$/), z.string().max(2000)).describe("Settings with test values. {port} is the port to listen on, {dir} an empty folder for data, {service} the address of a stand-in for other services. Never a real secret or a real service"),
  required: z.array(z.string().max(100)).max(20).describe("Names in env that production must set. The application should refuse to start without them"),
  health: z.string().startsWith("/").max(200).describe("Path that answers 2xx when it is ready"),
  requests: z.array(callSchema).max(30).describe("Normal use, in order, starting from an empty database"),
  service_answer: z.object({ status: z.number().int(), body: z.unknown() }).optional().describe("What the stand-in service answers when all is well"),
  keeps: z.object({ request: z.string().describe("Name of a GET request"), contains: z.string().min(1).max(300) }).optional().describe("Proof that data survives a restart: this request, asked again afterwards, has this text in its answer"),
  other_user: z.record(z.string(), z.string().max(2000)).optional().describe('Login headers of a second user or customer, to try the first one\'s data with: {"authorization": "Bearer {other_token}"}. seed or the requests have to create that user'),
  next_migration: z.object({ file: z.string().max(300), content: z.string().max(2000) }).optional().describe("A small example of the next migration, such as one that adds a column. It is put in the copy only, to see whether the next deploy works"),
  answer_within_seconds: z.number().min(1).max(60).default(30).describe("Longest wait a caller accepts when another service hangs: the limit of the load balancer or client, if the project states one"),
  start_within_seconds: z.number().min(1).max(120).default(30),
  accepted: z.record(z.string(), z.string().min(10).max(500)).optional().describe("A failed check that is right for this project, with the reason. A person has to confirm it"),
});
export type Recipe = z.infer<typeof recipeSchema>;
type Request = z.infer<typeof callSchema>;

export const CHECKS = {
  build: "It builds from a clean copy",
  migrate: "Migrations run on an empty database, and a second time",
  next_migration: "The next migration can be added and deployed",
  start: "It starts and reports that it is ready",
  requests: "Normal requests get the right answers",
  settings: "It refuses to start without a required setting, and names it",
  access: "Requests that carry a login fail without it",
  isolation: "One user cannot reach the data of another",
  bad_input: "Wrong input gets a 4xx answer and does not crash it",
  error_text: "Error answers do not show code or paths",
  body_limit: "It stops reading a very large body",
  service_fails: "It does not report success when another service fails",
  service_hangs: "It answers in time, and stays alive, when another service hangs",
  only_once: "The same request sent five times at once is carried out once",
  burst: "It answers many requests at once",
  shutdown: "On SIGTERM it finishes the request in progress and exits",
  restart: "Data is still there after a restart",
  upgrade: "A database with data from the previous version still works",
  rollback: "The previous version still works on the new database",
  secrets: "Its log holds no secrets",
} as const;
export type Check = keyof typeof CHECKS;
export interface CheckResult {
  check: Check;
  result: "pass" | "fail" | "unknown" | "accepted";
  detail: string;
}
export const rehearsalSchema = z.object({
  schema: z.literal(1),
  at: z.string(),
  platform: z.string(),
  /** Hash of all files that are not tests, so that a later change makes the result old. */
  code: z.string(),
  recipe: recipeSchema,
  checks: z.array(z.object({ check: z.enum(Object.keys(CHECKS) as [Check, ...Check[]]), result: z.enum(["pass", "fail", "unknown", "accepted"]), detail: z.string() })),
});
export type Rehearsal = z.infer<typeof rehearsalSchema>;

/** Changes when any file of the project changes, except tests and reports. */
export const codeHash = (root: string, git: Git) => {
  const hash = createHash("sha256");
  for (const rel of git.files()) if (!isTest(rel) && !/^\.productionize\/|\.md$/.test(rel)) hash.update(rel + "\0" + hashFile(root, rel) + "\n");
  return hash.digest("hex");
};

const pick = (value: unknown, path: string) => path.split(".").reduce<any>((at, key) => at?.[key], value);
/** The part of an output that says what went wrong. */
function last(text: string, length = 300): string {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line && !/^at |ExperimentalWarning|--trace-warnings/.test(line));
  const telling = lines.filter((line) => /error|exception|cannot|can't|fail|missing|required|refused|denied|not found/i.test(line));
  return (telling.length > 0 ? telling : lines).slice(-3).join(" ").replace(/\s+/g, " ").slice(0, length);
}

/** Text with {name} filled in, also inside a body. A value that is only {name} keeps its type. */
function fill(value: unknown, values: Map<string, unknown>): unknown {
  if (typeof value === "string") {
    const whole = /^\{(\w+)\}$/.exec(value)?.[1];
    if (whole !== undefined && values.has(whole)) return values.get(whole);
    return value.replace(/\{(\w+)\}/g, (text, name) => (values.has(name) ? String(values.get(name)) : text));
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, values));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, values)]));
  return value;
}
const toCall = (request: Request, values: Map<string, unknown>): Call => ({
  method: request.method, path: String(fill(request.path, values)),
  ...(request.headers && { headers: Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(fill(value, values))])) }),
  ...(request.raw_body !== undefined ? { body: String(fill(request.raw_body, values)) } : request.body !== undefined && { body: JSON.stringify(fill(request.body, values)) }),
});
const LOGIN = /^(?:authorization|cookie|x-api-key|x-auth-token|api-key)$/i;

export const commandsOf = (recipe: Recipe) => [...(recipe.build ?? []), ...(recipe.migrate ? [recipe.migrate] : []), ...(recipe.seed ? [recipe.seed] : []), recipe.start];

/** What to add to the recipe, so that a check can be decided next time. */
export const ADD: Partial<Record<Check, string>> = {
  build: "build, if it has to be built", migrate: "migrate", next_migration: "next_migration", settings: "required, with every setting that production must have", access: "a login header in the requests",
  isolation: "other_user, and a request with the ID of a saved item in its path", bad_input: "a request with a body", burst: "a GET request", restart: "keeps",
  service_fails: "{service} in env, and calls_service on the requests that need it", service_hangs: "the same", only_once: "only_once on a request that calls the service, such as a payment",
};

/** Many projects apply every .sql file of a folder in the order of their names. For those, the next migration can be made up here. */
function exampleMigration(files: string[]): Recipe["next_migration"] {
  const newest = files.filter((rel) => /migrat[^/]*\/[^/]+\.sql$/i.test(rel) && !/down\.sql$/i.test(rel)).sort().at(-1);
  if (!newest) return undefined;
  const name = posix.basename(newest);
  const digits = /^\d+/.exec(name)?.[0];
  const next = digits ? String(BigInt(digits) + 1n).padStart(digits.length, "0") + "_productionize_example.sql" : "zzz_productionize_example.sql";
  return { file: posix.join(posix.dirname(newest), next), content: "CREATE TABLE productionize_example (id INTEGER);\n" };
}

export interface RehearseOptions {
  root: string;
  git: Git;
  /** Knows the code from before the work, for the way there and back. */
  ledger?: Ledger;
  recipe: Recipe;
  signal?: AbortSignal | undefined;
  onProgress?: (done: number, total: number, message: string) => void;
}

export async function rehearse({ root, git, ledger, recipe, signal, onProgress }: RehearseOptions): Promise<Rehearsal> {
  if (sandboxed()) throw new UserError("The rehearsal has to reach the application on a local port, and cannot do that through --sandbox. Start the server without it, or leave the rehearsal out.");
  const scripts: Record<string, string> = existsSync(join(root, "package.json")) ? (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {}) : {};
  for (const line of commandsOf(recipe)) refuseInstall(line, scripts);
  for (const name of recipe.required) if (!(name in recipe.env)) throw new UserError(`${name} is listed as required but has no test value in env.`);
  if (recipe.next_migration && (posix.isAbsolute(recipe.next_migration.file) || posix.normalize(recipe.next_migration.file).startsWith("..") || existsSync(join(root, recipe.next_migration.file)))) throw new UserError("next_migration needs the path of a new file in the project.");
  const files = git.files().filter((rel) => !rel.startsWith(".productionize/"));
  const nextMigration = recipe.next_migration ?? exampleMigration(files);
  let size = 0;
  for (const rel of files) size += lstatSync(join(root, rel), { throwIfNoEntry: false })?.size ?? 0;
  if (files.length > 20_000 || size > 500 * 1024 * 1024) throw new UserError("The project is too large to copy.");

  const code = codeHash(root, git);
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "productionize-")));
  const scratch = join(temp, "scratch");
  mkdirSync(scratch);
  const { dir: copy, links } = copyTree(root, files, temp, "app");
  const answer = recipe.service_answer;
  const service = await new Stub(answer?.status ?? 200, JSON.stringify(answer?.body ?? {})).open();
  const alive = new Set<Running>();
  const results = new Map<Check, CheckResult>();
  const set = (check: Check, result: CheckResult["result"], detail: string) => {
    if (results.get(check)?.result === "fail") return; // the first reason is the useful one
    const reason = result === "fail" ? recipe.accepted?.[check] : undefined;
    results.set(check, { check, result: reason ? "accepted" : result, detail: reason ? `${detail} Accepted: ${reason}` : detail });
    onProgress?.(results.size, Object.keys(CHECKS).length, CHECKS[check]);
  };
  const stopped = () => {
    if (signal?.aborted) throw new UserError("Cancelled.");
  };
  let folders = 0;
  const newDir = () => {
    const dir = join(temp, "data-" + folders++);
    mkdirSync(dir);
    return dir;
  };
  const settings = (port: number, dir: string) => new Map<string, unknown>([["port", port], ["dir", dir.replaceAll("\\", "/")], ["service", `http://127.0.0.1:${service.port}`]]);
  const envFor = (port: number, dir: string, without?: string) =>
    Object.fromEntries(Object.entries(recipe.env).filter(([name]) => name !== without).map(([name, value]) => [name, String(fill(value, settings(port, dir)))]));
  const once = async (line: string[], dir: string, ms: number, where = copy) => {
    stopped();
    const run = launch(root, git, line, where, scratch, envFor(0, dir));
    alive.add(run);
    const done = await run.ended(ms);
    await run.kill();
    alive.delete(run);
    return { ok: done && run.exit()?.code === 0, why: done ? `exit code ${run.exit()?.code}` : "it did not end in time", output: run.output() };
  };
  /** Starts the application and waits until it is ready, ends, or runs out of time. */
  const start = async (dir: string, without?: string, where = copy) => {
    stopped();
    const port = await freePort();
    const run = launch(root, git, recipe.start, where, scratch, envFor(port, dir, without));
    alive.add(run);
    const until = Date.now() + recipe.start_within_seconds * 1000;
    let ready = false;
    while (!ready && Date.now() < until && !(await run.ended(100))) {
      const reply = await send(port, { method: "GET", path: recipe.health }, 2000);
      ready = reply !== null && reply.status >= 200 && reply.status < 300;
    }
    return { run, port, ready };
  };
  const stop = async (run: Running) => {
    await run.kill();
    alive.delete(run);
  };
  let seedError = "";
  const seed = async (dir: string, where = copy) => {
    if (!recipe.seed) return true;
    const done = await once(recipe.seed, dir, 60_000, where);
    if (!done.ok) seedError = `${done.why}. ${last(done.output)}`;
    return done.ok;
  };
  const healthy = async (port: number, ms = 5000) => {
    const reply = await send(port, { method: "GET", path: recipe.health }, ms);
    return reply !== null && reply.status < 500;
  };
  const seen: string[] = [];
  const secrets = new Set<string>();
  /** Sends the normal requests in order. Gives the first one that went wrong. */
  const walk = async (port: number, dir: string, around?: (request: Request, go: () => Promise<Reply | null>) => Promise<Reply | null | undefined>) => {
    const values = settings(port, dir);
    for (const [name, value] of Object.entries(envFor(port, dir))) values.set(name, value);
    const calls: { request: Request; call: Call; reply: Reply }[] = [];
    for (const request of recipe.requests) {
      stopped();
      const call = toCall(request, values);
      const go = () => send(port, call, recipe.answer_within_seconds * 1000);
      const reply = around ? await around(request, go) : await go();
      if (reply === undefined) continue; // judged by the caller
      if (reply?.status !== request.status) return { calls, values, wrong: `${request.name}: expected ${request.status}, got ${reply ? reply.status + " " + last(reply.body, 200) : "no answer"}` };
      calls.push({ request, call, reply });
      let json: unknown;
      try {
        json = JSON.parse(reply.body);
      } catch {
        // only a request that saves values needs JSON
      }
      for (const [name, path] of Object.entries(request.save ?? {})) {
        const value = pick(json, path);
        if (value === undefined) return { calls, values, wrong: `${request.name}: the answer has no "${path}"` };
        values.set(name, value);
        if (typeof value === "string" && value.length >= 12 && /key|token|secret|password/i.test(name + path)) secrets.add(value);
      }
    }
    return { calls, values, wrong: null };
  };

  /** A copy with the code as it was at the start of the work. Null when nothing has changed. */
  const previousVersion = (): string | null => {
    const begin = ledger!.start(git, files);
    const tree = git.tree(begin.base);
    const old = new Map<string, Buffer | null>();
    for (const rel of new Set([...files, ...tree.keys()])) {
      if (rel.startsWith(".productionize/") || isTest(rel) || rel.endsWith(".md")) continue;
      const blob = tree.get(rel);
      if (blob && !Object.hasOwn(begin.dirty, rel) && existsSync(join(root, rel)) && sameAsBlob(readFileSync(join(root, rel)), blob)) continue;
      const was = ledger!.original(git, begin, tree, rel);
      if ((was && hashOf(was)) !== hashFile(root, rel)) old.set(rel, was);
    }
    if (old.size === 0) return null;
    const made = copyTree(root, files, temp, "previous");
    links.push(...made.links);
    for (const [rel, was] of old) {
      const path = join(made.dir, rel);
      if (was === null) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, was);
      }
    }
    return made.dir;
  };

  try {
    for (const [name, value] of Object.entries(envFor(0, ""))) if (/secret|token|password|passwd|(?:^|_)key$|api_?key/i.test(name) && value.length >= 6) secrets.add(value);

    // ---- build, migrate, start ----
    if (!recipe.build?.length) set("build", "unknown", "No build command was given.");
    for (const line of recipe.build ?? []) {
      const done = await once(line, newDir(), 300_000);
      if (!done.ok) set("build", "fail", `${line.join(" ")}: ${done.why}. ${last(done.output)}`);
    }
    if (!results.has("build")) set("build", "pass", "Files that git ignores were not there, and it still built.");
    const prepared = async () => {
      const dir = newDir();
      const done = recipe.migrate ? await once(recipe.migrate, dir, 120_000) : null;
      if (done?.ok !== false) await seed(dir);
      return { dir, done };
    };
    const dir = newDir();
    const first = recipe.migrate ? await once(recipe.migrate, dir, 120_000) : null;
    if (!recipe.migrate) set("migrate", "unknown", "No migration command was given.");
    else if (!first!.ok) set("migrate", "fail", `On an empty database: ${first!.why}. ${last(first!.output)}`);
    else {
      const again = await once(recipe.migrate, dir, 120_000);
      set("migrate", again.ok ? "pass" : "fail", again.ok ? "Both runs ended with code 0." : `The second run failed, as it would on the next deploy: ${again.why}. ${last(again.output)}`);
    }

    if (!nextMigration || !recipe.migrate || results.get("migrate")!.result !== "pass") set("next_migration", "unknown", recipe.migrate ? "No example was given, or the migrations of today do not run." : "No migration command was given.");
    else {
      const added = join(copy, nextMigration.file);
      mkdirSync(dirname(added), { recursive: true });
      writeFileSync(added, nextMigration.content);
      const there = newDir();
      const one = await once(recipe.migrate, there, 120_000);
      const two = one.ok ? await once(recipe.migrate, there, 120_000) : one;
      rmSync(added);
      set("next_migration", one.ok ? (two.ok ? "pass" : "fail") : "unknown", !one.ok ? `The example itself does not run: ${last(one.output)}` : two.ok ? "It ran, and so did the deploy after it." : `With one more migration, the deploy after it fails: ${two.why}. ${last(two.output)}`);
    }

    const seeded = first?.ok === false ? true : await seed(dir);
    let { run, port, ready } = await start(dir);
    if (!ready) {
      set("start", "fail", `${run.exit() ? `It ended with code ${run.exit()!.code}` : `${recipe.health} was not ready after ${recipe.start_within_seconds} s`}. ${last(run.output())}`);
      for (const check of Object.keys(CHECKS) as Check[]) if (!results.has(check)) set(check, "unknown", "The application never became ready, so this shows nothing.");
      return { schema: 1, at: new Date().toISOString(), platform: process.platform, code, recipe, checks: order(results) };
    }
    set("start", "pass", `${recipe.health} answered.`);

    // ---- normal use, on which everything after it rests ----
    const normal = await walk(port, dir);
    const works = normal.wrong === null && recipe.requests.length > 0;
    if (!seeded && !works) set("requests", "fail", "The seed command failed. " + seedError);
    set("requests", works ? "pass" : recipe.requests.length === 0 ? "unknown" : "fail", works ? `${normal.calls.length} requests.` : (normal.wrong ?? "No requests were given."));
    const after = "It rests on the normal requests, and those did not all work.";

    // ---- access ----
    const closed = normal.calls.filter(({ call }) => Object.keys(call.headers ?? {}).some((name) => LOGIN.test(name)));
    if (closed.length === 0) set("access", "unknown", "No request carries a login header.");
    for (const { request, call } of closed) {
      const reply = await send(port, { ...call, headers: Object.fromEntries(Object.entries(call.headers!).filter(([name]) => !LOGIN.test(name))) }, 10_000);
      if (reply && reply.status < 400) set("access", "fail", `${request.name} answers ${reply.status} without its login.`);
    }
    if (!results.has("access")) set("access", "pass", `${closed.length} requests were refused without their login. `);

    // ---- another user's data ----
    const saved = new Set(recipe.requests.flatMap((request) => Object.keys(request.save ?? {})));
    const names = (value: unknown) => [...(JSON.stringify(value) ?? "").matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).filter((name) => saved.has(name));
    const personal = closed.filter(({ request }) => names([request.path, request.body]).length > 0);
    const login = Object.entries(recipe.other_user ?? {}).map(([name, value]) => [name, String(fill(value, normal.values))] as const);
    if (login.length === 0) set("isolation", "unknown", "The recipe has no second user.");
    else if (personal.length === 0) set("isolation", "unknown", "No request with a login names a saved item, such as /invoices/{invoice}.");
    else if (login.some(([, value]) => /\{\w+\}/.test(value))) set("isolation", "unknown", "other_user names a value that no request saved.");
    else {
      const own = new Set(login.map(([name]) => name.toLowerCase()));
      const other = (call: Call): Call => ({ ...call, headers: { ...Object.fromEntries(Object.entries(call.headers ?? {}).filter(([name]) => !own.has(name.toLowerCase()))), ...Object.fromEntries(login) } });
      // The second login has to work somewhere, or being refused would mean nothing.
      const general = closed.filter((call) => !personal.includes(call) && call.request.method === "GET");
      let known = general.length === 0;
      for (const { call, request } of general) known ||= (await send(port, other(call), 10_000))?.status === request.status;
      const open: string[] = [];
      for (const { request, call } of personal) {
        const reply = await send(port, other(call), 10_000);
        if (reply && reply.status < 400) open.push(`${request.name} (${reply.status})`);
      }
      if (open.length > 0) set("isolation", "fail", `A second user can use the items of the first: ${open.join(", ")}.`);
      else if (!known) set("isolation", "unknown", "The login of the second user works nowhere, so being refused shows nothing.");
      else set("isolation", "pass", `${personal.length} requests for the first user's items were refused for the second.`);
    }

    // ---- wrong input ----
    const withBody = normal.calls.filter(({ call }) => call.body !== undefined);
    const withJson = withBody.filter(({ request }) => request.raw_body === undefined);
    let tried = 0;
    const wrong: string[] = [];
    for (const { request, call } of withJson) {
      for (const [what, body] of wrongBodies(call.body!)) {
        stopped();
        tried++;
        const reply = await send(port, { ...call, body }, 10_000);
        if (reply && reply.status >= 400 && /(?:\n|\\n)\s+at \S|Traceback \(most recent|\.(?:[cm]?[jt]sx?|py|go|rb|php|java|cs|rs):\d+/.test(reply.body)) set("error_text", "fail", `${request.name} with ${what}: the answer shows where in the code it failed.`);
        if (reply && reply.status < 500) continue;
        const died = await run.ended(300);
        wrong.push(`${request.name} with ${what}: ${died ? "the process ended" : reply ? "answered " + reply.status : "no answer in 10 s"}`);
        if (died) {
          seen.push(run.output());
          await stop(run);
          ({ run, port, ready } = await start(dir));
        }
        if (!ready || reply === null) break; // one crash or hang of a request is enough to know
      }
      if (!ready) break;
    }
    if (wrong.length > 0) set("bad_input", "fail", wrong.slice(0, 6).join("; ") + (wrong.length > 6 ? `; and ${wrong.length - 6} more` : "") + ".");
    else set("bad_input", tried ? "pass" : "unknown", tried ? `${tried} wrong bodies got an answer below 500.` : "No request has a JSON body.");
    if (!results.has("error_text")) set("error_text", tried ? "pass" : "unknown", tried ? "No stack trace or file name in the answers." : "No request has a body.");

    // ---- a body without end ----
    if (withBody.length === 0) set("body_limit", "unknown", "No request has a body.");
    else if (ready) {
      const taken = await flood(port, withBody[0]!.call, 64 * 1024 * 1024, 30_000);
      const all = taken >= 60 * 1024 * 1024;
      set("body_limit", all ? "fail" : "pass", all ? `${withBody[0]!.request.name} read all of a 64 MB body. A few of these at once use up the memory. A proxy in front may have a limit; the application has none.` : `It stopped after about ${Math.round(taken / 1024 / 1024)} MB.`);
      if (await run.ended(300)) {
        set("bad_input", "fail", `The process ended when a client sent 64 MB to ${withBody[0]!.request.name} and hung up.`);
        ({ run, port, ready } = await start(dir));
      }
    }

    // ---- many at once ----
    const reads = normal.calls.filter(({ call }) => call.method === "GET");
    if (reads.length > 0 && ready) {
      const times: number[] = [];
      let bad = 0;
      await Promise.all(Array.from({ length: 20 }, async (_, lane) => {
        for (let i = 0; i < 15; i++) {
          const { call, request } = reads[(lane + i) % reads.length]!;
          const reply = await send(port, call, 15_000);
          if (reply?.status === request.status) times.push(reply.ms);
          else bad++;
        }
      }));
      times.sort((a, b) => a - b);
      // Limits on the rate of requests answer 429, and that is right.
      set("burst", bad === 0 ? "pass" : "fail", bad === 0 ? `300 reads, 20 at a time. 95 of 100 took at most ${times[Math.floor(times.length * 0.95)]} ms on this machine. This is no measure of capacity.` : `${bad} of 300 reads, 20 at a time, went wrong.`);
    } else set("burst", "unknown", "No GET request to repeat.");

    // ---- restart, and what the log holds ----
    const kept = recipe.keeps && normal.calls.find(({ request }) => request.name === recipe.keeps!.request && request.method === "GET");
    const before = kept && ready ? await send(port, kept.call, 10_000) : null;
    seen.push(run.output());
    await stop(run);
    ({ run, port, ready } = await start(dir));
    if (!recipe.keeps) set("restart", "unknown", "The recipe does not say what should be kept.");
    else if (!kept || !before?.body.includes(recipe.keeps.contains)) set("restart", "unknown", "The text was not there before the restart either, so this shows nothing.");
    else if (!ready) set("restart", "fail", "It did not start again with the data of the last run. " + last(run.output()));
    else {
      const reply = await send(port, kept.call, 10_000);
      const there = reply?.body.includes(recipe.keeps.contains) ?? false;
      set("restart", there ? "pass" : "fail", there ? "The process was killed, and the data was there afterwards." : `After a restart, ${recipe.keeps.request} no longer has "${recipe.keeps.contains}".`);
    }

    // ---- shutdown ----
    if (process.platform === "win32") set("shutdown", "unknown", "Windows has no SIGTERM. Run it on Linux, for example in CI: productionize rehearse.");
    else if (!ready) set("shutdown", "unknown", "It did not start again.");
    else {
      // A load balancer keeps idle connections open, and those must not hold up the exit.
      const idle = connect(port, "127.0.0.1").on("error", () => {});
      idle.write(`GET ${recipe.health} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`);
      const slow = withBody.find(({ request }) => request.status < 300 && !request.calls_service);
      const status = slow ? await sendInHalves(port, slow.call, async () => {
        await run.ended(300);
        run.signal("SIGTERM");
        await run.ended(700);
      }, 15_000) : (run.signal("SIGTERM"), 0);
      const gone = await run.ended(20_000);
      idle.destroy();
      if (status === null) set("shutdown", "fail", `A ${slow!.request.name} that was in progress got no answer.`);
      else if (!gone) set("shutdown", "fail", "It was still running 20 s after SIGTERM. The platform would kill it.");
      else set("shutdown", "pass", slow ? `The request in progress got ${status}, and the process ended.` : "The process ended. No request was in progress, because none has a body.");
    }
    seen.push(run.output());
    await stop(run);

    // ---- another service that fails or hangs ----
    if (!works || !recipe.requests.some((request) => request.calls_service)) for (const check of ["service_fails", "service_hangs"] as const) set(check, "unknown", works ? "No request is marked as calling another service." : after);
    else for (const [check, mode] of [["service_fails", "fail"], ["service_hangs", "hang"]] as const) {
      const fresh = await prepared();
      const app = await start(fresh.dir);
      if (!app.ready) set(check, "unknown", "It did not start.");
      else await walk(app.port, fresh.dir, async (request, go) => {
        if (!request.calls_service) return go();
        service.mode = mode;
        service.calls = 0;
        const asked = go();
        const live = mode === "hang" ? await healthy(app.port) : true;
        const reply = await asked;
        service.mode = "answer";
        if (service.calls === 0) set(check, "unknown", `${request.name} never called {service}, so this shows nothing.`);
        else if (reply === null) set(check, "fail", `${request.name} gave no answer within ${recipe.answer_within_seconds} s.`);
        else if (reply.status < 400) set(check, "fail", `${request.name} answered ${reply.status} although the service ${mode === "fail" ? "answered 503" : "never answered"}.`);
        else if (!live) set(check, "fail", `While ${request.name} waited, ${recipe.health} did not answer either.`);
        else if (!results.has(check)) set(check, "pass", `${request.name} answered ${reply.status}.`);
        return undefined;
      });
      if (!results.has(check)) set(check, "unknown", "The requests before it did not work.");
      service.mode = "answer";
      seen.push(app.run.output());
      await stop(app.run);
    }

    // ---- twice at once ----
    const single = recipe.requests.find((request) => request.only_once && request.calls_service);
    if (!works || !single) set("only_once", "unknown", works ? "No request is marked with both only_once and calls_service." : after);
    else {
      const fresh = await prepared();
      const app = await start(fresh.dir);
      if (app.ready) await walk(app.port, fresh.dir, async (request, go) => {
        if (request !== single) return go();
        service.mode = "slow";
        service.keys = [];
        await Promise.all([go(), go(), go(), go(), go()]);
        service.mode = "answer";
        const orders = new Set(service.keys.map((key, index) => key ?? index)).size;
        set("only_once", orders === 0 ? "unknown" : orders === 1 ? "pass" : "fail", orders === 0 ? "The service was never called." : orders === 1 ? `The service was called ${service.keys.length === 1 ? "once" : "several times with one idempotency key"}.` : `${request.name}, sent five times at once, made ${orders} separate calls to the service.`);
        return undefined;
      });
      if (!results.has("only_once")) set("only_once", "unknown", "The requests before it did not work.");
      seen.push(app.run.output());
      await stop(app.run);
    }

    // ---- the way from the previous version, and back ----
    const previous = ledger?.hasStart() ? previousVersion() : null;
    if (!previous || !recipe.migrate) for (const check of ["upgrade", "rollback"] as const) set(check, "unknown", recipe.migrate ? "There is no earlier version to compare with, or nothing has changed since." : "No migration command was given.");
    else {
      const own = newDir();
      const made = await once(recipe.migrate, own, 120_000, previous);
      if (made.ok) await seed(own, previous);
      const old = made.ok ? await start(own, undefined, previous) : null;
      if (!old?.ready) for (const check of ["upgrade", "rollback"] as const) set(check, "unknown", "The previous version does not start with this recipe.");
      else {
        const usual = await walk(old.port, own);
        const text = recipe.keeps?.contains;
        const shows = async (where: number, list: typeof usual) => {
          const call = list.calls.find(({ request }) => request.name === recipe.keeps?.request)?.call;
          return text !== undefined && call !== undefined && ((await send(where, call, 10_000))?.body.includes(text) ?? false);
        };
        const hadText = await shows(old.port, usual);
        await stop(old.run);
        const moved = await once(recipe.migrate, own, 120_000);
        const now = moved.ok ? await start(own) : null;
        if (!moved.ok) set("upgrade", "fail", `The migrations fail on a database of the previous version that holds data: ${moved.why}. ${last(moved.output)}`);
        else if (!now!.ready) set("upgrade", "fail", `It does not start on a database of the previous version. ${last(now!.run.output())}`);
        else if (hadText && !(await shows(now!.port, usual))) set("upgrade", "fail", `Data of the previous version is gone, or can no longer be read the same way: ${recipe.keeps!.request}.`);
        else set("upgrade", "pass", hadText ? "Data that the previous version wrote can still be read with the same request." : "It migrated and started. Whether old data is still right was not looked at.");
        if (now) await stop(now.run);
        const shared = await prepared();
        const back = shared.done!.ok ? await start(shared.dir, undefined, previous) : null;
        if (!back) set("rollback", "unknown", "The migrations do not run.");
        else {
          const again = back.ready ? await walk(back.port, shared.dir) : null;
          const worse = again === null || again.calls.length < usual.calls.length;
          set("rollback", worse ? "fail" : "pass", !worse ? "During a rolling deploy, and after going back, the previous version still works." : again ? `The previous version breaks on the new database: ${again.wrong}` : `The previous version does not start on the new database. ${last(back.run.output())}`);
          await stop(back.run);
        }
      }
      if (old) await stop(old.run);
    }

    // ---- settings ----
    if (recipe.required.length === 0) set("settings", "unknown", "No setting was given as required.");
    // With a database in place, so that only the setting is missing.
    const complete = recipe.required.length > 0 ? (await prepared()).dir : "";
    for (const name of recipe.required) {
      const app = await start(complete, name);
      const exit = app.run.exit();
      if (exit === null) set("settings", "fail", app.ready ? `Without ${name} it starts and says it is ready.` : `Without ${name} it neither works nor stops.`);
      else if (!app.run.output().includes(name)) set("settings", "fail", `Without ${name} it stops, but its message does not name the setting: ${last(app.run.output(), 150)}`);
      await stop(app.run);
    }
    if (!results.has("settings")) set("settings", "pass", `Tried without ${recipe.required.join(", ")}.`);

    const leaked = [...secrets].filter((secret) => seen.some((output) => output.includes(secret))).length;
    set("secrets", secrets.size === 0 ? "unknown" : leaked ? "fail" : "pass", secrets.size === 0 ? "No secret was in the settings or the answers." : leaked ? `${leaked} of ${secrets.size} secret values are in what the application printed.` : `None of ${secrets.size} secret values was printed.`);
    return { schema: 1, at: new Date().toISOString(), platform: process.platform, code, recipe, checks: order(results) };
  } finally {
    for (const run of alive) await run.kill();
    await service.close();
    // Remove the links themselves first, so that nothing can delete the real packages through them.
    for (const link of links) unlinkSync(link);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const order = (results: Map<Check, CheckResult>) => (Object.keys(CHECKS) as Check[]).flatMap((check) => results.get(check) ?? []);

/** Bodies that a client could send by mistake or on purpose. */
function wrongBodies(good: string): [string, string][] {
  const value: unknown = JSON.parse(good);
  const bodies: [string, string][] = [["broken JSON", "{bad"], ["an empty body", ""], ["null", "null"], ["a list", "[]"], ["an empty object", "{}"]];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bodies;
  for (const [key, field] of Object.entries(value).slice(0, 8)) {
    const change = (what: string, to: unknown) => bodies.push([`${key} as ${what}`, JSON.stringify({ ...value, [key]: to })]);
    change("null", null);
    change(typeof field === "string" ? "a number" : "text", typeof field === "string" ? 7 : "x");
    change("an object", { a: 1 });
    if (typeof field === "number") change("a huge number", 1e308);
    else if (typeof field === "string") change("text of 100,000 characters", "a".repeat(100_000));
  }
  return bodies;
}
