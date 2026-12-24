import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Git } from "./git.ts";
import { hashFile, hashOf, isFresh, type Ledger, type Proof } from "./ledger.ts";
import { fileInside, isTest, UserError } from "./project.ts";
import { type Runner, type TestOutcome, type TestRun } from "./runner.ts";

const MAX_FILES = 20_000;
const MAX_BYTES = 500 * 1024 * 1024;
/** After this long, a call answers with what it has. The rest can go in the next call. */
const MAX_CALL_MS = 10 * 60 * 1000;

export interface Claim {
  finding_id: string;
  test_name: string;
}
export interface ClaimResult extends Claim {
  result: Proof["result"];
  detail: string;
}
export interface ProveOptions {
  root: string;
  git: Git;
  ledger: Ledger;
  runner: Runner;
  testFile: string;
  claims: Claim[];
  timeoutMs: number;
  signal?: AbortSignal;
  /** Run again even when the recorded proof still matches the files. */
  force?: boolean;
  onProgress?: (done: number, total: number, message: string) => void;
}

/** Copies the working tree, links installed packages, and returns how to remove it all safely. */
function copyTree(root: string, files: string[], parent: string, name: string): { dir: string; links: string[] } {
  const dir = join(parent, name);
  const links: string[] = [];
  mkdirSync(dir);
  for (const rel of files) {
    if (!lstatSync(join(root, rel), { throwIfNoEntry: false })?.isFile()) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(join(root, rel), join(dir, rel));
  }
  for (const manifest of ["package.json", ...files.filter((rel) => rel.endsWith("/package.json"))]) {
    const modules = join(dirname(join(root, manifest)), "node_modules");
    const link = join(dirname(join(dir, manifest)), "node_modules");
    if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory() || lstatSync(link, { throwIfNoEntry: false })) continue;
    symlinkSync(modules, link, "junction");
    links.push(link);
  }
  return { dir, links };
}

const named = (run: TestRun, name: string) => {
  const exact = run.tests.filter((t) => t.name === name);
  return exact.length > 0 ? exact : run.tests.filter((t) => t.name.endsWith("." + name) || t.name.endsWith(" > " + name));
};

/** One result for a test that may report several times (parameters, subtests). */
function combine(tests: TestOutcome[]): "missing" | "skipped" | "passed" | "asserted" | "crashed" {
  if (tests.length === 0) return "missing";
  const failed = tests.filter((t) => t.outcome === "failed");
  if (failed.length > 0) return failed.some((t) => t.assertion) ? "asserted" : "crashed";
  return tests.some((t) => t.outcome === "skipped") ? "skipped" : "passed";
}

function judge(name: string, fixed: TestRun[], reverted: TestRun[]): { result: Proof["result"]; detail: string } {
  const lost = (run: TestRun) => run.timed_out && named(run, name).length === 0;
  if (fixed.some(lost)) return { result: "inconclusive", detail: "The test ran out of time with the fix in place." };
  if (reverted.some(lost)) return { result: "inconclusive", detail: "Without the fix the test hangs. Give the test its own time limit, so that it fails with an assertion instead." };
  const after = fixed.map((run) => combine(named(run, name)));
  const before = reverted.map((run) => combine(named(run, name)));
  if (after.some((s) => s === "skipped")) return { result: "inconclusive", detail: "The test was skipped, so it checked nothing." };
  if (new Set(after).size > 1 || new Set(before).size > 1) return { result: "inconclusive", detail: "The test gives different results on the same code, or it depends on other tests in the file." };
  if (after[0] !== "passed") return { result: "not_proven", detail: "The test does not pass with the fix in place." };
  switch (before[0]) {
    case "asserted":
      return { result: "proven", detail: "Fails on an assertion without the fix and passes with it, twice each." };
    case "crashed":
      return { result: "weak", detail: "Without the fix the test crashes instead of failing an assertion. Assert on the bad outcome, so that a missing import cannot pass for proof." };
    case "passed":
      return { result: "not_proven", detail: "The test also passes without the fix. Either it does not check this defect, or it loads an installed copy of the code." };
    default:
      return { result: "inconclusive", detail: "Without the fix the test file could not run at all, often because it imports something the fix added. Test through code that exists in both versions." };
  }
}

/**
 * Runs the test on two copies of the working tree that differ only in the finding's files.
 * A change in the result can then only come from the fix.
 */
export async function proveFixes(options: ProveOptions): Promise<ClaimResult[]> {
  const { root, git, ledger, runner, claims, signal } = options;
  const test = fileInside(root, options.testFile).rel;
  const files = git.files().filter((rel) => !rel.startsWith(".productionize/"));
  if (files.length > MAX_FILES) throw new UserError(`The project has more than ${MAX_FILES} files, too many to copy. Record the finding as fixed_unproven.`);
  let bytes = 0;
  for (const rel of files) bytes += lstatSync(join(root, rel), { throwIfNoEntry: false })?.size ?? 0;
  if (bytes > MAX_BYTES) throw new UserError("The project is larger than 500 MB, too large to copy. Record the finding as fixed_unproven.");

  if (!ledger.hasStart()) throw new UserError("There is no starting point to compare with. Run scan_repo before you change code.");
  const start = ledger.start(git, files);
  const tree = git.tree(start.base);

  // Claims about the same files share their test runs. A proof that still holds is not run again.
  const groups = new Map<string, { fixFiles: string[]; claims: Claim[] }>();
  const results: ClaimResult[] = [];
  const provenNow = new Set<string>();
  for (const claim of claims) {
    const finding = ledger.get(claim.finding_id);
    if (!options.force && finding.proof?.result === "proven" && finding.proof.test_file === test && finding.proof.test_name === claim.test_name && isFresh(root, finding.proof)) {
      results.push({ ...claim, result: "proven", detail: "Proven earlier, and nothing it covers has changed." });
      continue;
    }
    const fixFiles = finding.files.filter((rel) => !isTest(rel) && rel !== test).sort();
    const changed = fixFiles.filter((rel) => {
      const original = ledger.original(git, start, tree, rel);
      return (original ? hashOf(original) : null) !== hashFile(root, rel);
    });
    if (changed.length === 0) {
      throw new UserError(`No file of finding ${finding.id} has changed since the start (${finding.files.join(", ")}). Fix it first, or use record_finding to list the files the fix changed.`);
    }
    const key = changed.join("\0");
    if (!groups.has(key)) groups.set(key, { fixFiles: changed, claims: [] });
    groups.get(key)!.claims.push(claim);
  }

  if (groups.size === 0) return results;

  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "productionize-")));
  const scratch = join(temp, "scratch");
  mkdirSync(scratch);
  const links: string[] = [];
  const total = 2 + groups.size * 2;
  let done = 0;
  const once = async (dir: string, names: string[] | null, limit: number, what: string) => {
    if (signal?.aborted) throw new UserError("Cancelled.");
    const run = await runner.run(dir, test, names, scratch, limit, signal);
    options.onProgress?.(++done, total, what);
    return run;
  };
  const pending = [...groups.values()].flatMap((group) => group.claims);

  try {
    const fixedCopy = copyTree(root, files, temp, "fixed");
    links.push(...fixedCopy.links);
    const began = Date.now();
    const whole = await once(fixedCopy.dir, null, options.timeoutMs, "Ran the test file with the fix");
    // A run that hangs without the fix should cost seconds, so the limit follows the time it really takes.
    const limit = Math.min(options.timeoutMs, Math.max(10_000, 4 * (Date.now() - began)));
    const names = whole.tests.map((t) => t.name);
    for (const { test_name } of pending) {
      const matches = new Set(named(whole, test_name).map((t) => t.name.replace(/\[.*\]$/, "")));
      if (matches.size === 1 || (matches.size === 0 && whole.timed_out)) continue;
      const listed = names.length > 0 ? ` Tests found: ${names.slice(0, 40).join("; ")}` : ` No test ran. End of the output: ${whole.tail.slice(-800)}`;
      throw new UserError(`${matches.size === 0 ? "No test is" : "More than one test is"} called "${test_name}" in ${test}.${listed}`);
    }

    const fixed = [whole];
    if (!whole.timed_out) fixed.push(await once(fixedCopy.dir, [...new Set(pending.map((c) => c.test_name))], limit, "Ran the named tests with the fix again"));

    let index = 0;
    for (const group of groups.values()) {
      if (Date.now() - began > MAX_CALL_MS) {
        results.push(...group.claims.map((claim) => ({ ...claim, result: "inconclusive" as const, detail: "Not tried: this call used its 10 minutes. Call prove_fix again for these." })));
        continue;
      }
      const copy = copyTree(root, files, temp, `reverted-${index++}`);
      links.push(...copy.links);
      for (const rel of group.fixFiles) {
        const original = ledger.original(git, start, tree, rel);
        if (original) {
          mkdirSync(dirname(join(copy.dir, rel)), { recursive: true });
          writeFileSync(join(copy.dir, rel), original);
        } else rmSync(join(copy.dir, rel), { force: true });
      }
      const wanted = [...new Set(group.claims.map((claim) => claim.test_name))];
      const shared: TestRun[] = [];
      for (let i = 0; i < 2 && !shared[0]?.timed_out; i++) shared.push(await once(copy.dir, wanted, limit, "Ran the named tests without the fix"));
      for (const claim of group.claims) {
        let reverted = shared;
        // One test that hangs hides the ones after it, so give those a run of their own.
        if (shared[0]!.timed_out && wanted.length > 1) {
          reverted = [];
          for (let i = 0; i < 2 && !reverted[0]?.timed_out; i++) reverted.push(await once(copy.dir, [claim.test_name], limit, "Ran one test without the fix"));
        }
        const verdict = judge(claim.test_name, fixed, reverted);
        results.push({ ...claim, ...verdict });
        const finding = ledger.get(claim.finding_id);
        // A second, weaker claim does not take away a proof that still holds. A forced rerun trusts
        // only what it has just seen, because the recorded proof may be forged.
        const holds = provenNow.has(finding.id) || (!options.force && finding.proof?.result === "proven" && isFresh(root, finding.proof));
        if (verdict.result === "proven") provenNow.add(finding.id);
        else if (holds) continue;
        ledger.save({
          ...finding,
          proof: {
            ...verdict, test_file: test, test_name: claim.test_name, test_hash: hashFile(root, test)!,
            files: Object.fromEntries(group.fixFiles.map((rel) => [rel, hashFile(root, rel)])), at: new Date().toISOString(),
          },
        });
      }
    }
    return results;
  } finally {
    // Remove the links themselves first, so that nothing can delete the real packages through them.
    for (const link of links) unlinkSync(link);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
