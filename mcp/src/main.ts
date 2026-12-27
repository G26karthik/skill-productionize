import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import manifest from "../package.json" with { type: "json" };
import { checkGate, evidenceTable } from "./gate.ts";
import { Git } from "./git.ts";
import { Ledger } from "./ledger.ts";
import { openRoot, UserError } from "./project.ts";
import { proveFixes } from "./prove.ts";
import { runnerFor } from "./runner.ts";
import { scan } from "./scan.ts";
import { serverFactory } from "./server.ts";

const HELP = `productionize ${manifest.version}

  productionize [serve]           Run the MCP server on stdin and stdout
  productionize scan [path]       List candidates. Writes nothing
  productionize gate              Check the evidence. Exit code 0 passed, 1 blocked, 2 incomplete

  --root <folder>    Project folder. Default: CLAUDE_PROJECT_DIR, then the current folder
  --allow-run        Let the server run the project's tests without asking
  --base <ref>       gate: compare with this commit instead of the saved start (for CI)
  --rerun-proofs     gate: run every recorded proof again. Needs --allow-run
  --json             Machine-readable output
`;

async function main(): Promise<number | undefined> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: "string" }, "allow-run": { type: "boolean", default: false }, base: { type: "string" }, "rerun-proofs": { type: "boolean", default: false },
      json: { type: "boolean", default: false }, help: { type: "boolean", default: false }, version: { type: "boolean", default: false },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.version) return void console.log(manifest.version);
  const folder = values.root ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const allowRun = values["allow-run"] || process.env.PRODUCTIONIZE_ALLOW_RUN === "1";
  const [command = "serve", path] = positionals;

  if (command === "serve") {
    serveStdio(serverFactory({ root: folder, allowRun, version: manifest.version }));
    console.error(`productionize ${manifest.version} is listening. Project: ${folder}`);
    return undefined;
  }
  const root = openRoot(folder);
  const git = Git.open(root);
  if (command === "scan") {
    const { matches: _, ...result } = scan(root, git, path);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const c of result.candidates) console.log(`${c.file}:${c.line}  [${c.severity}] ${c.title}  (${c.rule})`);
      console.log(`${result.candidates.length} candidates in ${result.files_scanned} files. Read each one; a candidate is not a verdict.${result.incomplete ? ` INCOMPLETE: ${result.incomplete}.` : ""}`);
    }
    return result.incomplete ? 2 : 0;
  }
  if (command === "gate") {
    let base: string | undefined;
    if (values.base) {
      base = git?.commit(values.base) ?? undefined;
      if (!base) throw new UserError(`No such commit: ${values.base}. In CI, fetch the full history.`);
    }
    const ledger = new Ledger(root, base);
    if (values["rerun-proofs"]) {
      if (!git) throw new UserError("--rerun-proofs needs a git repository.");
      if (!allowRun) throw new UserError("--rerun-proofs runs the project's tests. Add --allow-run.");
      const byTest = Map.groupBy(ledger.all().filter((f) => f.status !== "dismissed" && f.proof?.result === "proven"), (f) => f.proof!.test_file);
      for (const [testFile, findings] of byTest) {
        const claims = findings.map((f) => ({ finding_id: f.id, test_name: f.proof!.test_name }));
        for (const r of (await proveFixes({ root, git, ledger, runner: runnerFor(root, git, testFile), testFile, claims, timeoutMs: 120_000, force: true })).results) console.error(`${r.finding_id}: ${r.result}. ${r.detail}`);
      }
    }
    const gate = checkGate(root, git, ledger);
    if (values.json) console.log(JSON.stringify(gate, null, 2));
    else console.log([...gate.blockers.map((b) => `BLOCKED  ${b}`), ...gate.gaps.map((g) => `GAP      ${g}`), "", evidenceTable(gate)].join("\n"));
    return { passed: 0, blocked: 1, incomplete: 2 }[gate.gate];
  }
  throw new UserError(`Unknown command: ${command}\n\n${HELP}`);
}

try {
  const code = await main();
  if (code !== undefined) process.exitCode = code;
} catch (error) {
  if (!(error instanceof UserError) && (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS") !== true) throw error;
  console.error((error as Error).message);
  process.exitCode = 3;
}
