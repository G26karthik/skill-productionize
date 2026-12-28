import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import {
  acceptedContent, type CallToolResult, CLIENT_CAPABILITIES_META_KEY, type InputRequiredResult, inputRequired, inputResponse, McpServer, type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { answer, answerSchema, auditSchema, openQuestions, QUESTIONS, unitsOf } from "./audit.ts";
import { CHECKLISTS, TOPICS } from "./checklists.ts";
import { checkGate, evidenceTable, STATES } from "./gate.ts";
import { Git } from "./git.ts";
import { type Finding, FINDING_ID, Ledger } from "./ledger.ts";
import { estimateLoad, QUANTITIES, type Quantity } from "./load.ts";
import { openRoot, UserError } from "./project.ts";
import { sandboxed } from "./process.ts";
import { proveFixes } from "./prove.ts";
import { ADD, CHECKS, commandsOf, type Recipe, recipeSchema, rehearsalSchema, rehearse } from "./rehearse.ts";
import { SEVERITIES } from "./rules.ts";
import { runnerFor } from "./runner.ts";
import { listFiles, recordCandidates, scan } from "./scan.ts";

export interface Options {
  root: string;
  /** The user started the server with --allow-run, so tests need no further approval. */
  allowRun: boolean;
  version: string;
}

const PAGE = 40;
const INSTRUCTIONS = `Makes a codebase ready for production: finds defects, starts the application and tries to break it, proves fixes and checks the evidence. You read, judge and edit; this server runs, counts and keeps the list.
Order: scan_repo before any change (it saves the starting point) -> audit, until it has no more questions -> rehearse_deploy, to see what fails when it runs -> record_finding -> fix -> prove_fix after your last edit -> rehearse_deploy again -> check_gate before you report.
For a library or a small script, leave out rehearse_deploy. get_checklist topic "workflow" has the full method.`;

const severity = z.enum(SEVERITIES);
const text = (value: string) => [{ type: "text" as const, text: value }];

/** One finding as the model sends it. An existing ID updates that finding. */
const findingInput = z.object({
  id: z.string().regex(FINDING_ID).optional().describe("Set this to judge a scan candidate or update a finding. Leave it out for a new one."),
  title: z.string().min(3).max(160).optional(),
  trigger: z.string().min(3).max(600).optional().describe("The input or event that sets it off"),
  outcome: z.string().min(3).max(600).optional().describe("What goes wrong, and for whom"),
  severity: severity.optional(),
  files: z.array(z.string().max(500)).min(1).max(50).optional().describe("Source files with the defect or its fix, relative to the project"),
  status: z.enum(["open", "fixed_unproven", "needs_human", "dismissed"]).describe("open: real, to be fixed or already being proven. fixed_unproven: fixed, but prove_fix cannot run it"),
  reason: z.string().max(1000).optional().describe("Needed for all but open. For dismissed: why it is not a defect. For fixed_unproven: what you ran and what it printed"),
  recommendation: z.string().max(1000).optional().describe("For needs_human: what you would do"),
});

function newId(title: string, file: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "finding";
  return `${slug}-${createHash("sha256").update(title + "\0" + file).digest("hex").slice(0, 6)}`;
}

function toFinding(input: z.infer<typeof findingInput>, ledger: Ledger, root: string, knownAtStart: (rel: string) => boolean): Finding {
  if (!input.id && input.title && input.files) {
    // Without an ID it is meant as new. The same finding again is an update; another one must not replace it.
    const id = newId(input.title, posix.normalize(input.files[0]!.replaceAll("\\", "/")));
    const known = ledger.all().find((finding) => finding.id === id);
    if (known && (known.trigger !== input.trigger || known.outcome !== input.outcome)) throw new UserError(`There is already a finding with this title and file: ${id}. Pass that id to update it, or give the new finding another title.`);
    if (known) return toFinding({ ...input, id }, ledger, root, knownAtStart);
  }
  const old = input.id ? ledger.get(input.id) : undefined;
  const files = input.files?.map((file) => {
    const rel = posix.normalize(file.replaceAll("\\", "/"));
    if (rel.startsWith("..") || posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.includes("\0")) throw new UserError(`Outside the project: ${file}. Use paths relative to the project root.`);
    if (!existsSync(join(root, rel)) && !knownAtStart(rel)) throw new UserError(`No such file in the project: ${file}.`);
    return rel;
  });
  const title = input.title ?? old?.title;
  const outcome = input.outcome ?? old?.outcome;
  const trigger = input.trigger ?? (old?.status === "candidate" && input.status === "open" ? undefined : old?.trigger);
  const level = input.severity ?? old?.severity;
  const where = files ?? old?.files;
  if (!title || !outcome || !trigger || !level || !where) {
    throw new UserError(`${input.id ?? input.title ?? "A finding"} needs title, trigger, outcome, severity and files. If you cannot name the trigger and the outcome, it is not a finding.`);
  }
  if (input.status !== "open" && !input.reason && !(input.status === "needs_human" && input.recommendation)) throw new UserError(`${input.id ?? title}: status ${input.status} needs a reason.`);
  const sameFiles = old && where.join("\0") === old.files.join("\0");
  return {
    schema: 1, id: old?.id ?? newId(title, where[0]!), source: old?.source ?? "review",
    ...(old?.rule && { rule: old.rule }), ...(old?.line && { line: old.line }), title, trigger, outcome, severity: level, files: where, status: input.status,
    ...(input.reason && { reason: input.reason }), ...(input.recommendation && { recommendation: input.recommendation }),
    // A proof covers the files it ran with, so it does not survive a change of files.
    ...(sameFiles && old.proof && { proof: old.proof }),
  };
}

function savedRecipe(ledger: Ledger): Recipe {
  const saved = ledger.record("rehearsal", rehearsalSchema);
  if (!saved) throw new UserError("No recipe is saved yet. Say how to start the application and what normal use is.");
  return saved.recipe;
}

function canAsk(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, { elicitation?: unknown } | undefined> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities();
  // A client may be able to open links for the user, but not show a form.
  const elicitation = capabilities?.elicitation as { form?: unknown; url?: unknown } | undefined;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

export function serverFactory(options: Options): () => McpServer {
  // Opened on first use, so that a wrong folder gives a readable tool error and not a dead server.
  let project: { root: string; git: Git | null; ledger: Ledger } | undefined;
  const open = () => {
    if (!project) {
      const root = openRoot(options.root);
      project = { root, git: Git.open(root), ledger: new Ledger(root) };
    }
    return project;
  };
  const approved = new Set<string>();
  // Tools that write take turns, because the client may call several at once.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T> | T): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => {});
    return next;
  };
  const guarded = async <T extends CallToolResult | InputRequiredResult>(work: () => Promise<T> | T): Promise<T | CallToolResult> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof UserError) return { content: text(error.message), isError: true };
      const id = randomUUID().slice(0, 8);
      console.error(`[productionize] ${id}`, error);
      return { content: text(`Unexpected error ${id}. Details are in the server's log. Do this step by hand and say so.`), isError: true };
    }
  };

  return () => {
    const server = new McpServer(
      { name: "productionize", title: "Productionize", version: options.version },
      { instructions: INSTRUCTIONS, logger: { warn: (...args: unknown[]) => console.error("[mcp]", ...args) } },
    );

    /** Null when the user has allowed it. Otherwise the question to ask, or an error that says what to do instead. */
    const consent = (ctx: ServerContext, what: string, message: string, title: string, otherwise: string): InputRequiredResult | null => {
      if (options.allowRun || approved.has(what)) return null;
      const answer = inputResponse(ctx.mcpReq.inputResponses, "approve");
      if (acceptedContent(ctx.mcpReq.inputResponses, "approve", z.object({ allow: z.boolean() }))?.allow !== true) {
        if (answer.kind === "elicit") throw new UserError(`The user did not allow this to run. Do not ask again. Instead, ${otherwise}.`);
        if (!canAsk(server, ctx)) throw new UserError(`This client cannot ask the user for approval. The user can start the server with --allow-run. Until then, ${otherwise}.`);
        return inputRequired({ inputRequests: { approve: inputRequired.elicit({ message, requestedSchema: z.object({ allow: z.boolean().meta({ title }) }) }) } });
      }
      approved.add(what);
      return null;
    };

    server.registerTool(
      "scan_repo",
      {
        title: "Scan the project",
        description:
          "Scans the project for production defects that leave a pattern, and suggests a tier with evidence. Run it before changing code: the first run saves the starting point that later proofs compare with. Results are candidates to read and judge, not verdicts. Writes only to .productionize/.",
        inputSchema: z.object({
          path: z.string().max(500).optional().describe("Folder or file to scan, relative to the project. Default: everything"),
          cursor: z.string().regex(/^\d{1,6}$/).optional().describe("next_cursor from the previous page"),
          record: z.boolean().default(true).describe("False for a look that writes nothing"),
          restart: z.boolean().default(false).describe("Start a new run from the current state. Existing proofs then compare with the new start"),
        }),
        outputSchema: z.object({
          suggested_tier: z.number(), signals: z.array(z.object({ tier: z.number(), because: z.string(), file: z.string() })),
          languages: z.record(z.string(), z.number()), files_scanned: z.number(), skipped: z.record(z.string(), z.number()), incomplete: z.string().nullable(),
          total: z.number(), new: z.number(), next_cursor: z.string().optional(), notes: z.array(z.string()),
          candidates: z.array(z.object({ id: z.string(), rule: z.string(), title: z.string(), severity, file: z.string(), line: z.number(), status: z.string() })),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ path, cursor, record, restart }) =>
        guarded(() => inTurn(() => {
          const { root, git, ledger } = open();
          const notes: string[] = [];
          if (record) {
            if (!git) notes.push("Not a git repository: prove_fix and the change checks will not work. To use them, run git init, commit everything, and scan again.");
            else {
              try {
                ledger.start(git, listFiles(root, git), restart);
              } catch (error) {
                if (!(error instanceof UserError)) throw error;
                notes.push(error.message);
              }
            }
          }
          const result = scan(root, git, path);
          const added = record ? recordCandidates(ledger, result) : 0;
          const status = new Map(ledger.all().map((finding) => [finding.id, finding.status]));
          const from = Number(cursor ?? 0);
          const page = result.candidates.slice(from, from + PAGE).map((c) => ({ ...c, status: status.get(c.id) ?? "candidate" }));
          const next = from + PAGE < result.candidates.length ? String(from + PAGE) : undefined;
          const structuredContent = {
            suggested_tier: result.suggested_tier, signals: result.signals, languages: result.languages, files_scanned: result.files_scanned,
            skipped: result.skipped, incomplete: result.incomplete, total: result.candidates.length, new: added, ...(next && { next_cursor: next }), notes, candidates: page,
          };
          const lines = [
            `Suggested tier T${result.suggested_tier}${result.signals.length > 0 ? ": " + result.signals.map((s) => `${s.because} (${s.file})`).join("; ") : ""}. Check it against the README.`,
            `${result.files_scanned} files scanned. ${result.candidates.length} candidates to judge${next ? `; next page: cursor ${next}` : ""}.`,
            ...(result.incomplete ? [`INCOMPLETE: ${result.incomplete}.`] : []),
            ...notes,
            ...page.map((c) => `- ${c.id} [${c.severity}, ${c.status}] ${c.file}:${c.line} ${c.title}`),
          ];
          return { content: text(lines.join("\n")), structuredContent };
        })),
    );

    server.registerTool(
      "record_finding",
      {
        title: "Record findings",
        description:
          "Saves your judgement: new findings from your own audit, or a decision on scan candidates. A finding needs a trigger and an outcome. There is no status for proven: only prove_fix can set that.",
        inputSchema: z.object({ findings: z.array(findingInput).min(1).max(40) }),
        outputSchema: z.object({ saved: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })) }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ findings }) =>
        guarded(() => inTurn(() => {
          const { root, git, ledger } = open();
          const start = git && ledger.hasStart() ? ledger.start(git, []) : undefined;
          const tree = start && git ? git.tree(start.base) : undefined;
          const ready = findings.map((input) => toFinding(input, ledger, root, (rel) => tree?.has(rel) ?? false));
          const twice = ready.find((finding, index) => ready.findIndex((other) => other.id === finding.id) !== index);
          if (twice) throw new UserError(`Two findings in this call are both ${twice.id}. Nothing was saved. Give them different titles, or send one of them.`);
          for (const finding of ready) ledger.save(finding);
          const saved = ready.map(({ id, title, status }) => ({ id, title, status }));
          return { content: text(saved.map((s) => `${s.id}: ${s.status}`).join("\n")), structuredContent: { saved } };
        })),
    );

    server.registerTool(
      "prove_fix",
      {
        title: "Prove fixes with a test",
        description:
          "Runs one test file on two temporary copies of the project that differ only in the fixed files. Proven means the named test fails on an assertion without the fix and passes with it, twice. Runs project code, so the user must approve it. Also takes the fix apart and reports changed lines that no proven test needs. Runs pytest, unittest, node:test, Jest, Vitest, go test, cargo test, JUnit (Maven, Gradle), dotnet test, PHPUnit, RSpec and Minitest. Call it once per test file, with all its claims, after your last edit: a later change to the test or the fixed files makes a proof stale.",
        inputSchema: z.object({
          test_file: z.string().max(500).describe("Test file, relative to the project"),
          claims: z.array(z.object({ finding_id: z.string().regex(FINDING_ID), test_name: z.string().min(1).max(300).describe("Name of the test that shows this fix") })).min(1).max(40),
          timeout_seconds: z.number().int().min(5).max(600).default(120).describe("Limit for the first run of the whole file. Later runs get a limit based on how long that took"),
        }),
        outputSchema: z.object({
          results: z.array(z.object({ finding_id: z.string(), test_name: z.string(), result: z.string(), detail: z.string() })),
          parts: z.object({ tried: z.number(), total: z.number(), untested: z.array(z.string()) }).nullable(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      ({ test_file, claims, timeout_seconds }, ctx): Promise<CallToolResult | InputRequiredResult> =>
        guarded<CallToolResult | InputRequiredResult>(async () => {
          const { root, git, ledger } = open();
          if (!git) throw new UserError("prove_fix needs a git repository to know what the code was before. Record the finding as fixed_unproven.");
          const runner = runnerFor(root, git, test_file);
          const question = consent(ctx, runner.exe, `Productionize wants to run tests from this project (first: ${test_file}) with ${runner.label}. ${sandboxed() ? "They run on temporary copies, inside the sandbox command you set." : "They run on temporary copies, but with your rights: they can read files and use the network."} This allows such tests until the server stops.`, "Allow this project's tests to run", "run the test yourself and record the finding as fixed_unproven, with the command and result");
          if (question) return question;
          const token = ctx.mcpReq._meta?.progressToken;
          const { results, parts } = await inTurn(() =>
            proveFixes({
              root, git, ledger, runner, testFile: test_file, claims, timeoutMs: timeout_seconds * 1000, signal: ctx.mcpReq.signal,
              onProgress: (progress, total, message) => {
                if (token !== undefined) void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress, total, message } }).catch(() => {});
              },
            }),
          );
          const lines = results.map((r) => `${r.finding_id}: ${r.result.toUpperCase()}. ${r.detail}`);
          if (parts && parts.untested.length > 0) lines.push(`These changed lines can go and every proven test still passes: ${parts.untested.join(", ")}. Test the ones that matter, and remove the ones that serve no finding.`);
          if (parts && parts.tried < parts.total) lines.push(`Took out ${parts.tried} of ${parts.total} changed parts, then stopped for time.`);
          return { content: text(lines.join("\n")), structuredContent: { results, parts } };
        }),
    );

    server.registerTool(
      "audit",
      {
        title: "Work through the code",
        description:
          "Gives the next parts of the code to read, with the questions that fit each part, until every one has an answer. Call it without answers to begin, then with your answers to get the next parts. An answer needs the line that shows it. For a defect, call record_finding first and give its ID.",
        inputSchema: z.object({
          answers: z.array(answerSchema).max(120).default([]).describe("Your answers to the parts you were given"),
          path: z.string().max(500).optional().describe("Only this folder or file"),
        }),
        outputSchema: z.object({
          next: z.array(z.object({ file: z.string(), from: z.number(), to: z.number(), questions: z.array(z.string()), look_at: z.array(z.number()) })),
          questions: z.record(z.string(), z.string()), parts_left: z.number(), parts: z.number(),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ answers, path }) =>
        guarded(() => inTurn(() => {
          const { root, git, ledger } = open();
          const units = unitsOf(root, git, path);
          const audit = answer(root, ledger, ledger.record("audit", auditSchema) ?? {}, unitsOf(root, git), answers);
          if (answers.length > 0) ledger.keep("audit", audit);
          const left = openQuestions(audit, units);
          // As much as can be read with care at once.
          let lines = 0;
          const next = left.filter((unit, index) => (lines += unit.to - unit.from + 1) <= 600 || index === 0).slice(0, 12);
          const asked = Object.fromEntries(Object.entries(QUESTIONS).filter(([name]) => next.some((unit) => unit.questions.includes(name as keyof typeof QUESTIONS))));
          return {
            content: text(next.length === 0 ? `Every question has an answer (${units.length} parts). Next: rehearse_deploy for an application, then fix.` : [
              `${left.length} of ${units.length} parts are open. Read these, look for defects that no list names too, and answer each question:`,
              ...next.map((unit) => `- ${unit.file}:${unit.from}-${unit.to} | ${unit.questions.join(", ")}${unit.look_at.length > 0 ? ` | lines ${unit.look_at.join(", ")}` : ""}`),
              "", ...Object.entries(asked).map(([name, question]) => `${name}: ${question}`),
            ].join("\n")),
            structuredContent: { next: next.map(({ file, from, to, questions, look_at }) => ({ file, from, to, questions, look_at })), questions: asked, parts_left: left.length, parts: units.length },
          };
        })),
    );

    server.registerTool(
      "rehearse_deploy",
      {
        title: "Start the application and try to break it",
        description:
          "Starts the application from a clean copy with test settings and does to it what production will do: migrations twice and once more, normal requests, a second user, wrong input, a huge body, a service that fails or hangs, a payment sent five times at once, a restart, SIGTERM, a missing setting, and the way from the previous version and back. No model decides the result. You say how to start it and what normal use is. Runs project code, so the user must approve it. Run it before you fix, to find defects, and again after your last edit. Not for libraries and scripts.",
        inputSchema: z.object({ recipe: recipeSchema.optional().describe("Leave it out to run the saved recipe again") }),
        outputSchema: z.object({ checks: z.array(z.object({ check: z.string(), question: z.string(), result: z.string(), detail: z.string() })), passed: z.number(), failed: z.number(), unknown: z.number() }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      ({ recipe: given }, ctx): Promise<CallToolResult | InputRequiredResult> =>
        guarded<CallToolResult | InputRequiredResult>(async () => {
          const { root, git, ledger } = open();
          if (!git) throw new UserError("rehearse_deploy needs a git repository, to know which files belong to the project.");
          const recipe = given ?? savedRecipe(ledger);
          const lines = commandsOf(recipe).map((line) => line.join(" "));
          const question = consent(ctx, "rehearse " + lines.join("\n"), `Productionize wants to start this project on your machine, from a temporary copy, with test settings: ${lines.join(" ; ")}. It runs with your rights: it can read files and use the network.`, "Allow these commands", "tell the user which commands you would have run");
          if (question) return question;
          const token = ctx.mcpReq._meta?.progressToken;
          const result = await inTurn(async () => {
            const done = await rehearse({
              root, git, ledger, recipe, signal: ctx.mcpReq.signal,
              onProgress: (progress, total, message) => {
                if (token !== undefined) void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress, total, message } }).catch(() => {});
              },
            });
            ledger.keep("rehearsal", done);
            return done;
          });
          const works = result.checks.some((c) => c.check === "requests" && c.result === "pass");
          const hints = works ? result.checks.flatMap((c) => (c.result === "unknown" && ADD[c.check] ? [`- ${c.check}: ${ADD[c.check]}`] : [])) : [];
          const count = (name: string) => result.checks.filter((c) => c.result === name).length;
          const sorted = [...result.checks].sort((a, b) => ["fail", "accepted", "unknown", "pass"].indexOf(a.result) - ["fail", "accepted", "unknown", "pass"].indexOf(b.result));
          return {
            content: text([
              `${count("pass")} passed, ${count("fail")} failed, ${count("unknown")} unknown. Record each failure as a finding, unless the recipe is wrong. An unknown is not a pass: improve the recipe if you can.`,
              ...sorted.map((c) => `- ${c.result.toUpperCase()} ${c.check}: ${CHECKS[c.check]}. ${c.detail}`),
              ...(hints.length > 0 ? ["", "To decide more, call again with these in the recipe, where they fit the project:", ...hints] : []),
            ].join("\n")),
            structuredContent: { checks: sorted.map((c) => ({ ...c, question: CHECKS[c.check] })), passed: count("pass"), failed: count("fail"), unknown: count("unknown") },
          };
        }),
    );

    server.registerTool(
      "check_gate",
      {
        title: "Check the evidence",
        description:
          "Recomputes the state of the work from the code, the ledger and git: findings without a decision, fixes without proof, proofs that went stale, changed files that no finding explains, and deleted or weakened tests. Changes nothing. 'passed' means the evidence is complete, not that every defect was found.",
        inputSchema: z.object({}),
        outputSchema: z.object({
          gate: z.enum(["passed", "blocked", "incomplete"]), counts: z.partialRecord(z.enum(STATES), z.number()), blockers: z.array(z.string()), gaps: z.array(z.string()),
          unexplained_changes: z.array(z.string()), weakened_checks: z.array(z.string()), untested_lines: z.array(z.string()), evidence_markdown: z.string(),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () =>
        guarded(() => inTurn(() => {
          const { root, git, ledger } = open();
          const gate = checkGate(root, git, ledger);
          const evidence = evidenceTable(gate, 100);
          const short = (items: string[]) => [...items.slice(0, 30), ...(items.length > 30 ? [`and ${items.length - 30} more`] : [])];
          const list = (title: string, items: string[]) => (items.length > 0 ? [title, ...short(items).map((item) => `- ${item}`)] : []);
          const count = Object.entries(gate.counts).map(([state, n]) => `${n} ${state.replaceAll("_", " ")}`).join(", ");
          return {
            content: text([
              `Gate ${gate.gate.toUpperCase()}: ${count || "no findings"}.`,
              ...list("Blocks the gate:", gate.blockers), ...list("Gaps:", gate.gaps), ...list("Changed, but in no finding:", gate.unexplained_changes),
              "", "For the report:", evidence,
            ].join("\n")),
            structuredContent: {
              gate: gate.gate, counts: gate.counts, blockers: short(gate.blockers), gaps: gate.gaps, unexplained_changes: short(gate.unexplained_changes),
              weakened_checks: short(gate.weakened_checks), untested_lines: short(gate.untested_lines), evidence_markdown: evidence,
            },
          };
        })),
    );

    server.registerTool(
      "estimate_load",
      {
        title: "Do the load arithmetic",
        description:
          "Turns stated numbers into peak rate, requests in flight, busy database connections, stored data, worst-case retries and error budget, now and at larger scale. Arithmetic only: it does not predict what will break. Each input says where it came from, and results that rest on an assumption are marked.",
        inputSchema: z.object({
          inputs: z.array(z.object({
            name: z.enum(Object.keys(QUANTITIES) as [Quantity, ...Quantity[]]).describe(Object.entries(QUANTITIES).map(([name, meaning]) => `${name}: ${meaning}`).join(". ")),
            value: z.number().positive().max(1e15),
            source: z.enum(["repo", "user", "assumed"]).describe("repo: read in the project. user: they said so. assumed: your guess"),
          })).min(1).max(20),
          attempts_per_layer: z.array(z.number().int().min(1).max(20)).max(10).optional().describe("Tries at each layer between the user and the last dependency"),
          dependency_availability: z.array(z.number().gt(0).max(1)).max(50).optional().describe("Availability of each dependency a request needs, for example 0.999"),
          growth: z.array(z.number().gt(1).max(1e6)).max(4).optional().describe("Growth in users to compute. Default 10 and 100"),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (request) =>
        guarded(() => {
          const result = estimateLoad(request);
          const show = (figures: typeof result.now) => figures.map((f) => `- ${f.name.replaceAll("_", " ")}: ${f.value.toLocaleString("en-US")} ${f.unit} (${f.formula})${f.assumed.length > 0 ? ` [rests on assumed ${f.assumed.join(", ")}]` : ""}`);
          if (result.now.length === 0 && result.worst_case_calls_per_request === undefined && result.error_budget_minutes_per_30_days === undefined) {
            throw new UserError("Not enough inputs for any figure. Start with daily_users, requests_per_user_per_day and peak_to_average.");
          }
          return {
            content: text([
              "Now:", ...show(result.now), ...result.growth.flatMap((g) => (g.figures.length > 0 ? [`At ${g.factor}x users:`, ...show(g.figures.filter((f) => f.name !== "pool_total"))] : [])),
              ...(result.worst_case_calls_per_request ? [`Worst case, one user request becomes ${result.worst_case_calls_per_request} calls to the last dependency.`] : []),
              ...(result.error_budget_minutes_per_30_days !== undefined ? [`Error budget: ${result.error_budget_minutes_per_30_days} minutes per 30 days.`] : []),
              ...result.compared, ...(result.unconfirmed.length > 0 ? [`Nobody has confirmed: ${result.unconfirmed.join(", ")}. Say so wherever you use these figures.`] : []),
            ].join("\n")),
            structuredContent: { ...result },
          };
        }),
    );

    server.registerTool(
      "get_checklist",
      {
        title: "Get a checklist",
        description: "Returns one part of the method: workflow (start here), reliability, security, operations, scale, enterprise, llm-agents or languages. Not needed when the productionize skill is loaded.",
        inputSchema: z.object({ topic: z.enum(TOPICS) }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      ({ topic }) => ({ content: text(CHECKLISTS[topic]) }),
    );

    return server;
  };
}
