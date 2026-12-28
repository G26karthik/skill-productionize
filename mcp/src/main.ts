import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import manifest from "../package.json" with { type: "json" };
import { changedFiles, checkGate, evidenceTable, isCarried } from "./gate.ts";
import { Git } from "./git.ts";
import { annotations, summary } from "./github.ts";
import { hashFile, hashOf, Ledger } from "./ledger.ts";
import { useSandbox } from "./process.ts";
import { isInside, isTest, openRoot, UserError } from "./project.ts";
import { proveFixes } from "./prove.ts";
import { CHECKS, rehearsalSchema, rehearse } from "./rehearse.ts";
import { runnerFor } from "./runner.ts";
import { ruleById } from "./rules.ts";
import { readSarif, writeSarif } from "./sarif.ts";
import { scan } from "./scan.ts";
import { serverFactory } from "./server.ts";

const HELP = `productionize ${manifest.version}

  productionize [serve]           Run the MCP server on stdin and stdout
  productionize scan [path]       List candidates and explain them. Writes nothing
  productionize import <file>     Take the results of another scanner (SARIF) into the findings
  productionize rehearse          Start the application with the saved recipe and try to break it. Needs --allow-run.
                                  Exit code 0 nothing failed, 1 a check failed, 3 it could not run
  productionize gate              Check the evidence. Exit code 0 passed, 1 blocked, 2 incomplete, 3 it could not run

  --root <folder>    Project folder. Default: CLAUDE_PROJECT_DIR, then the current folder
  --allow-run        Let the server run the project's tests without asking
  --sandbox <cmd>    Run tests inside this command, for example bwrap. {temp} is the folder with the copies
  --base <ref>       gate: judge only what changed since the branch left this commit (for CI)
  --rerun-proofs     gate: run the proofs of this change again. Needs --allow-run
  --github           gate: annotate the pull request and write the job summary
  --sarif <file>     gate: also write the findings in SARIF format
  --json             Machine-readable output
`;

/** Writes a report. A repository could have planted a link at its place, to have another file overwritten. */
function writeReport(root: string, path: string, text: string): void {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  if (isInside(root, target) && !isInside(root, realpathSync.native(dirname(target)))) throw new UserError(`${path} leads out of the project through a link.`);
  rmSync(target, { force: true });
  writeFileSync(target, text, { flag: "wx" });
}

/** Files that are not as in the commit, so that evidence is not filed under a commit it does not belong to. */
function uncommitted(root: string, git: Git, commit: string): string[] {
  const tree = git.tree(commit);
  const gone = [...tree.keys()].filter((rel) => !lstatSync(join(root, rel), { throwIfNoEntry: false }));
  return [...changedFiles(root, git.files(), tree), ...gone].filter((rel) => !rel.startsWith(".productionize/")).sort();
}

async function main(): Promise<number | undefined> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: "string" }, "allow-run": { type: "boolean", default: false }, base: { type: "string" }, "rerun-proofs": { type: "boolean", default: false },
      json: { type: "boolean", default: false }, github: { type: "boolean", default: false }, sarif: { type: "string" }, sandbox: { type: "string" },
      help: { type: "boolean", default: false }, version: { type: "boolean", default: false },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.version) return void console.log(manifest.version);
  const folder = values.root ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const allowRun = values["allow-run"] || process.env.PRODUCTIONIZE_ALLOW_RUN === "1";
  const [command = "serve", path] = positionals;
  if (values.sandbox !== undefined) useSandbox(folder, values.sandbox);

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
      for (const [id, group] of Map.groupBy(result.candidates, (c) => c.rule)) {
        const rule = ruleById.get(id)!;
        console.log(`${rule.title} [${rule.severity}]\n  What goes wrong: ${rule.risk}\n  What to do: ${rule.fix}`);
        for (const c of group) console.log(`    ${c.file}:${c.line}`);
      }
      console.log(`${result.candidates.length} candidates in ${result.files_scanned} files. Read each one; a candidate is not a verdict.${result.incomplete ? ` INCOMPLETE: ${result.incomplete}.` : ""}`);
    }
    return result.incomplete ? 2 : 0;
  }
  if (command === "import") {
    if (!path) throw new UserError("Give the SARIF file: productionize import results.sarif");
    const full = resolve(root, path);
    const size = statSync(full, { throwIfNoEntry: false })?.size;
    if (size === undefined) throw new UserError(`File not found: ${path}`);
    if (size > 50 * 1024 * 1024) throw new UserError("The SARIF file is larger than 50 MB.");
    const { findings, outside, left_out } = readSarif(root, readFileSync(full, "utf8"));
    const ledger = new Ledger(root);
    const known = new Set(ledger.all().map((f) => f.id));
    const fresh = findings.filter((f) => !known.has(f.id));
    for (const finding of fresh) ledger.save(finding);
    console.log(`${findings.length} results read, ${fresh.length} new. Each one is a candidate to judge.${outside ? ` ${outside} outside the project were skipped.` : ""}${left_out ? ` ${left_out} over the limit were left out.` : ""}`);
    return 0;
  }
  if (command === "rehearse") {
    if (!git) throw new UserError("rehearse needs a git repository.");
    if (!allowRun) throw new UserError("rehearse starts the project's application. Add --allow-run.");
    const ledger = new Ledger(root);
    const saved = ledger.record("rehearsal", rehearsalSchema);
    if (!saved) throw new UserError("There is no .productionize/rehearsal.json. Let your agent call rehearse_deploy once, and commit that file.");
    const { checks, platform } = await rehearse({ root, git, ledger, recipe: saved.recipe });
    if (values.json) console.log(JSON.stringify({ productionize: manifest.version, commit: git.commit(), platform, checks }, null, 2));
    else for (const c of checks) console.log(`${c.result.toUpperCase().padEnd(9)}${CHECKS[c.check]}. ${c.detail.replace(/[\r\n]+/g, " ")}`);
    return checks.some((c) => c.result === "fail") ? 1 : 0;
  }
  if (command === "gate") {
    let base: string | undefined;
    if (values.base) {
      const other = git?.commit(values.base);
      if (!other) throw new UserError(`No such commit: ${values.base}. In CI, fetch the full history.`);
      base = git!.mergeBase(other) ?? undefined;
      if (!base) throw new UserError(`This branch and ${values.base} have no commit in common. In CI, fetch the full history.`);
    }
    const ledger = new Ledger(root, base);
    if (values["rerun-proofs"]) {
      if (!git) throw new UserError("--rerun-proofs needs a git repository.");
      if (!allowRun) throw new UserError("--rerun-proofs runs the project's tests. Add --allow-run.");
      const tree = base ? git.tree(base) : undefined;
      const claimed = ledger.all().filter((f) => f.status !== "dismissed" && f.proof?.result === "proven" && !(tree && isCarried(root, tree, f.id)));
      const refuse = (id: string, detail: string) => {
        const finding = ledger.get(id);
        ledger.save({ ...finding, proof: { ...finding.proof!, result: "inconclusive", detail } });
        console.error(`${id}: inconclusive. ${detail}`);
      };
      // Without a change there is nothing to take out, so the claim cannot be checked and does not count.
      const changed = (rel: string) => {
        const blob = tree?.get(rel);
        return !isTest(rel) && hashFile(root, rel) !== (blob ? hashOf(git.blob(blob)) : null);
      };
      const here = claimed.filter((f) => !tree || f.files.some(changed));
      for (const f of claimed) if (!here.includes(f)) refuse(f.id, "Its fix is not part of this change, so the proof could not be run again.");
      for (const [testFile, findings] of Map.groupBy(here, (f) => f.proof!.test_file)) {
        const claims = findings.map((f) => ({ finding_id: f.id, test_name: f.proof!.test_name }));
        try {
          for (const r of (await proveFixes({ root, git, ledger, runner: runnerFor(root, git, testFile), testFile, claims, timeoutMs: 120_000, force: true })).results) console.error(`${r.finding_id}: ${r.result}. ${r.detail}`);
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          for (const f of findings) refuse(f.id, error.message);
        }
      }
    }
    const gate = checkGate(root, git, ledger);
    const prefix = git?.prefix() ?? "";
    if (values.sarif) writeReport(root, values.sarif, writeSarif(gate, manifest.version, prefix));
    if (values.github) {
      for (const remark of annotations(gate, prefix)) console.log(remark);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(gate));
    }
    // Which code, compared with what, checked by which version: without these the result is no evidence later.
    const commit = git?.commit() ?? null;
    // One line each: a line break in a findings file could start a workflow command in the log.
    const line = (label: string, items: string[]) => items.map((item) => label.padEnd(9) + item.replace(/[\r\n]+/g, " "));
    if (values.json) console.log(JSON.stringify({ productionize: manifest.version, checked_at: new Date().toISOString(), commit, uncommitted: commit ? uncommitted(root, git!, commit) : [], base: base ?? null, ...gate }, null, 2));
    else console.log([...line("BLOCKED", gate.blockers), ...line("GAP", gate.gaps), "", evidenceTable(gate)].join("\n"));
    return { passed: 0, blocked: 1, incomplete: 2 }[gate.gate];
  }
  throw new UserError(`Unknown command: ${command}\n\n${HELP}`);
}

try {
  const code = await main();
  if (code !== undefined) process.exitCode = code;
} catch (error) {
  const mistake = error instanceof UserError || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
  console.error(mistake ? (error as Error).message : error); // a crash must not look like exit code 1, a blocked gate
  process.exitCode = 3;
}
