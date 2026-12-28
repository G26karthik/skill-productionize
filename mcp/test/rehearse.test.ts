import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { answer, type Audit, openQuestions, unitsOf } from "../src/audit.ts";
import { checkGate } from "../src/gate.ts";
import { type Check, recipeSchema, rehearse } from "../src/rehearse.ts";
import { finding, git, project, put, tools } from "./helpers.ts";

// A private temp folder, to see what is left behind.
const temp = mkdtempSync(join(tmpdir(), "pz-rehearse-"));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
after(() => {
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("productionize-")), [], "nothing is left behind");
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/*
 * A small shop with every fault behind a switch. Each check has to be green on the good shop and red on the one with its
 * fault. Without the second half, a check that never fails would look like a good one.
 */
const FAULTS = ["migrate", "next_migration", "settings", "access", "isolation", "bad_input", "error_text", "body_limit", "only_once", "burst", "restart", "secrets", "service_fails", "service_hangs", "shutdown"] as const;
const shop = (fault: string) => String.raw`
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const fault = ${JSON.stringify(fault)};
const { PORT, DATA, TOKEN = fault === "settings" ? "dev" : undefined, GATEWAY } = process.env;
if (!TOKEN) { console.error("TOKEN is missing"); process.exit(1); }
if (fault === "secrets") console.log("token", TOKEN);
const file = DATA + "/db.json";
if (!existsSync(file)) { console.error("no database"); process.exit(1); }
const db = JSON.parse(readFileSync(file, "utf8"));
const save = () => fault !== "restart" && writeFileSync(file, JSON.stringify(db));
const paying = new Map();
let busy = 0;
const pay = async (order) => {
  let answer;
  try {
    answer = await fetch(GATEWAY + "/charge", { method: "POST", signal: fault === "service_hangs" ? undefined : AbortSignal.timeout(1000) });
  } catch { return 504; }
  if (!answer.ok && fault !== "service_fails") return 502;
  order.paid = true; save();
  return 200;
};
const server = createServer(async (req, res) => {
  const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  try {
    if (req.url === "/health") return send(200, "ok");
    if (fault === "burst" && ++busy > 5) { setTimeout(() => busy--, 50); return send(500, "busy"); }
    setTimeout(() => busy--, 50);
    let text = "";
    for await (const chunk of req) {
      if (text.length > 1e6 && fault !== "body_limit") { res.writeHead(413, { connection: "close" }); res.end(); return req.destroy(); }
      if (text.length < 2e6) text += chunk;
    }
    const login = (req.headers.authorization ?? "").replace("Bearer ", "");
    if (req.method === "POST" && req.url === "/users") {
      if (login !== TOKEN && fault !== "access") return send(401, {});
      const key = "key-" + "x".repeat(12) + db.users.length; db.users.push(key); save();
      return send(201, { key });
    }
    const user = db.users.indexOf(login);
    if (user < 0 && fault !== "access") return send(401, {});
    if (req.method === "POST" && req.url === "/orders") {
      let body;
      if (fault === "bad_input") body = JSON.parse(text);
      else try { body = JSON.parse(text); } catch { return send(400, {}); }
      if (fault !== "bad_input" && (typeof body?.note !== "string" || body.note.length > 1000)) return send(400, {});
      db.orders.push({ id: db.orders.length + 1, user, note: body.note.trim() }); save();
      return send(201, { id: db.orders.length });
    }
    const [, id, act] = /^\/orders\/(\d+)(\/pay)?$/.exec(req.url) ?? [];
    const order = db.orders.find((o) => o.id === Number(id) && (o.user === user || fault === "isolation" || fault === "access"));
    if (!order) return send(404, {});
    if (!act) return send(200, order);
    if (fault === "only_once") return send(await pay(order), {});
    if (!paying.has(order)) paying.set(order, pay(order).finally(() => paying.delete(order)));
    return send(order.paid ? 200 : await paying.get(order), {});
  } catch (error) {
    send(fault === "bad_input" ? 500 : 400, { error: fault === "error_text" || fault === "bad_input" ? error.stack : "no" });
  }
});
if (fault !== "shutdown") process.on("SIGTERM", () => { server.close(() => process.exit(0)); server.closeIdleConnections(); });
else process.on("SIGTERM", () => {});
server.listen(PORT, "127.0.0.1");
`.replace('try { body = JSON.parse(text); } catch { return send(400, {}); }', fault === "error_text" ? "body = JSON.parse(text);" : "try { body = JSON.parse(text); } catch { return send(400, {}); }");
const MIGRATE = (fault: string) => `
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const file = process.env.DATA + "/db.json";
const db = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { done: [], users: [], orders: [] };
for (const name of readdirSync("migrations").sort()) {
  if (db.done.includes(name) && ${fault !== "next_migration"}) continue;
  if (db.done.includes(name) && (name !== "001.txt" || ${fault === "migrate"})) { console.error("Error: " + name + " was applied already"); process.exit(1); }
  if (!db.done.includes(name)) db.done.push(name);
}
writeFileSync(file, JSON.stringify(db));
`;
const files = (fault: string) => ({ "server.mjs": shop(fault), "migrate.mjs": fault === "migrate" ? MIGRATE(fault).replace("&& true) continue", "&& false) continue") : MIGRATE(fault), "migrations/001.txt": "orders" });
const login = { authorization: "Bearer {key}" };
const recipe = recipeSchema.parse({
  migrate: ["node", "migrate.mjs"], start: ["node", "server.mjs"], health: "/health", env: { PORT: "{port}", DATA: "{dir}", TOKEN: "test-token-123", GATEWAY: "{service}" }, required: ["TOKEN"],
  requests: [
    { name: "create user", method: "POST", path: "/users", headers: { authorization: "Bearer {TOKEN}" }, status: 201, save: { key: "key" } },
    { name: "create other user", method: "POST", path: "/users", headers: { authorization: "Bearer {TOKEN}" }, status: 201, save: { other: "key" } },
    { name: "create order", method: "POST", path: "/orders", headers: login, body: { note: "blue lamp" }, status: 201, save: { order: "id" } },
    { name: "read order", method: "GET", path: "/orders/{order}", headers: login, status: 200 },
    { name: "pay order", method: "POST", path: "/orders/{order}/pay", headers: login, status: 200, calls_service: true, only_once: true },
  ],
  other_user: { authorization: "Bearer {other}" }, keeps: { request: "read order", contains: "blue lamp" }, next_migration: { file: "migrations/002.txt", content: "x" }, answer_within_seconds: 4, start_within_seconds: 10,
});
async function run(t: TestContext, fault: string, change: Partial<typeof recipe> = {}) {
  const root = project(t, files(fault));
  const { repo } = tools(root);
  const done = await rehearse({ root, git: repo, recipe: { ...recipe, ...change } });
  return { root, done, of: (check: Check) => done.checks.find((c) => c.check === check)! };
}
const unix = process.platform !== "win32";

test("a sound application passes every check that can run here", async (t) => {
  const { done } = await run(t, "none");
  const others = done.checks.filter((c) => c.result !== "pass").map((c) => c.check);
  assert.deepEqual(others, ["build", ...(unix ? [] : ["shutdown"]), "upgrade", "rollback"], JSON.stringify(done.checks, null, 1));
});

test("the rehearsal sees each fault", { concurrency: 4 }, async (t) => {
  await Promise.all(FAULTS.map((fault) => t.test(fault, { skip: fault === "shutdown" && !unix && "no SIGTERM here" }, async (t) => {
    const { of } = await run(t, fault);
    assert.equal(of(fault).result, "fail", JSON.stringify(of(fault)));
  })));
});

test("a second login that works nowhere proves nothing", async (t) => {
  const requests = [...recipe.requests, { name: "who am I", method: "GET" as const, path: "/orders/{order}", headers: { authorization: "Bearer {key}" }, status: 200 }];
  const { of } = await run(t, "none", { other_user: { authorization: "Bearer nobody" }, requests: [...requests.slice(0, 5)] });
  assert.notEqual(of("isolation").result, "fail");
});

test("a seed command and an upload that is not JSON work, and .sql migrations need no example", async (t) => {
  const root = project(t, {
    "migrations/001_a.sql": "x", "migrate.mjs": 'import { existsSync, readdirSync, writeFileSync } from "node:fs";\nconst f = process.env.DATA + "/m";\nif (existsSync(f) && readdirSync("migrations").length > 1) { console.error("Error: 001_a.sql ran twice"); process.exit(1); }\nwriteFileSync(f, "");\n',
    "server.mjs": 'import { createServer } from "node:http";\nimport { readFileSync } from "node:fs";\nconst user = readFileSync(process.env.DATA + "/user", "utf8");\ncreateServer(async (q, r) => { let b = ""; try { for await (const c of q) b += c; } catch { return; } r.writeHead(q.url === "/health" ? 200 : q.headers["x-api-key"] !== user ? 401 : b === "raw text" ? 201 : 400).end("{}"); }).listen(process.env.PORT);\n',
  });
  const { checks } = await rehearse({ root, git: tools(root).repo, recipe: recipeSchema.parse({
    migrate: ["node", "migrate.mjs"], seed: ["node", "-e", "require('fs').writeFileSync(process.env.DATA + '/user', 'anna')"], start: ["node", "server.mjs"], health: "/health", env: { PORT: "{port}", DATA: "{dir}" }, required: [],
    requests: [{ name: "upload", method: "POST", path: "/files", headers: { "X-Api-Key": "anna", "content-type": "text/plain" }, raw_body: "raw text", status: 201 }],
  }) });
  const result = Object.fromEntries(checks.map((c) => [c.check, c.result]));
  assert.deepEqual([result.requests, result.access, result.bad_input, result.next_migration], ["pass", "pass", "unknown", "fail"], JSON.stringify(checks, null, 1));
});

test("nothing passes when the application does not start", async (t) => {
  const { done, of } = await run(t, "none", { start: ["node", "missing.mjs"] });
  assert.equal(of("start").result, "fail");
  assert.deepEqual(done.checks.filter((c) => c.result === "pass").map((c) => c.check), ["migrate", "next_migration"]);
});

test("the way from the previous version and back is tried", async (t) => {
  const root = project(t, files("none"));
  const { begin, ledger, repo } = tools(root);
  begin();
  const go = async () => {
    const { checks } = await rehearse({ root, git: repo, ledger, recipe });
    return Object.fromEntries(checks.filter((c) => ["upgrade", "rollback"].includes(c.check)).map((c) => [c.check, c.result]));
  };
  put(root, { "server.mjs": shop("none") + "// new\n" });
  assert.deepEqual(await go(), { upgrade: "pass", rollback: "pass" });
  // The new version renames a field that the old one needs.
  put(root, { "server.mjs": shop("none").replaceAll("db.orders", "db.sales"), "migrate.mjs": MIGRATE("none").replace("orders: []", "sales: []") });
  assert.deepEqual(await go(), { upgrade: "fail", rollback: "fail" });
});

test("installs, sandboxes and files outside are refused before anything runs", async (t) => {
  const root = project(t, { ...files("none"), "package.json": '{"scripts":{"setup":"npm ci","build":"tsc"}}' });
  const { repo } = tools(root);
  for (const build of [["npm", "ci"], ["npm", "run", "setup"], ["pnpm", "--silent", "install"]]) await assert.rejects(rehearse({ root, git: repo, recipe: { ...recipe, build: [build] } }), /installs packages/);
  await assert.rejects(rehearse({ root, git: repo, recipe: { ...recipe, start: ["./server"] } }), /not found on PATH|not with a file/);
  await assert.rejects(rehearse({ root, git: repo, recipe: { ...recipe, next_migration: { file: "../x.sql", content: "" } } }), /new file in the project/);
});

test("the gate holds the rehearsal against the code, and knows when it is old", async (t) => {
  const root = project(t, files("settings"));
  const { begin, ledger, repo } = tools(root);
  begin();
  const gate = () => checkGate(root, repo, ledger);
  assert.match(gate().gaps.join(), /never started and tried/);
  ledger.keep("rehearsal", await rehearse({ root, git: repo, ledger, recipe }));
  assert.match(gate().blockers.join(), /refuses to start without a required setting, and names it: no\. Without TOKEN it starts/);
  ledger.keep("rehearsal", await rehearse({ root, git: repo, ledger, recipe: { ...recipe, accepted: { settings: "The token is only used in development." } } }));
  assert.deepEqual(gate().blockers, []);
  assert.match(gate().gaps.join(), /A person has to confirm.*only used in development/);
  put(root, { "server.mjs": shop("none") });
  assert.match(gate().gaps.join(), /changed after the last rehearsal/);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "x");
  const cli = fileURLToPath(new URL("../dist/productionize.mjs", import.meta.url));
  const ran = (...args: string[]) => spawnSync(process.execPath, [cli, "rehearse", "--root", root, ...args], { encoding: "utf8" });
  assert.equal(ran().status, 3);
  assert.equal(ran("--allow-run").status, 0, ran("--allow-run").stdout);
});

test("the audit asks until every part has an answer that points at a line", (t) => {
  const root = project(t, { "api.js": "app.get('/x', (req, res) => {\n  db.query('SELECT a FROM t');\n});\n\n", "long.js": "x();\n".repeat(310) + "fetch(url);\n", "notes.md": "x", "plain.js": "export const a = 1;\n", "m/001.sql": "CREATE TABLE t (a INT);\n" });
  const { ledger, repo } = tools(root);
  const units = unitsOf(root, repo);
  assert.deepEqual(units.map((u) => [u.file, u.from]), [["api.js", 1], ["long.js", 301], ["m/001.sql", 1]]);
  const give = (audit: Audit, ...list: Parameters<typeof answer>[4]) => answer(root, ledger, audit, units, list);
  const fine = { verdict: "fine" as const, because: "The value is checked here." };
  assert.throws(() => give({}, { file: "api.js", question: "input", line: 4, ...fine }), /nothing on line 4/);
  assert.throws(() => give({}, { file: "nope.js", question: "input", line: 1, ...fine }), /not on the list/);
  assert.throws(() => give({}, { file: "api.js", question: "input", verdict: "finding", line: 1, finding_id: "not-there" }), /record the finding first/);
  assert.throws(() => give({}, { file: "api.js", question: "input", verdict: "fine", line: 1 }), /say what in line 1/);
  ledger.save(finding({ files: ["api.js"] }));
  let audit = give({}, { file: "api.js", question: "input", verdict: "finding", line: 1, finding_id: "total-is-wrong" });
  assert.deepEqual(openQuestions(audit, units)[0]!.questions.includes("input"), false);
  for (const unit of units) audit = give(audit, ...unit.questions.map((question) => ({ file: unit.file, question, line: unit.file === "long.js" ? 311 : 1, ...fine })));
  audit = give(audit);
  assert.deepEqual(openQuestions(audit, units), []);
});
