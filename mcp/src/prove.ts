import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { Git } from "./git.ts";
import { hashFile, hashOf, isFresh, type Ledger, type Proof, untestedLines } from "./ledger.ts";
import { fileInside, isInside, isTest, UserError } from "./project.ts";
import { codePieces, oldCodeNewTests, without } from "./pieces.ts";
import type { Runner, TestOutcome, TestRun } from "./process.ts";

const MAX_FILES = 20_000;
const MAX_BYTES = 500 * 1024 * 1024;
/** After this long, a call answers with what it has. The rest can go in the next call. */
const MAX_CALL_MS = 10 * 60 * 1000;
/** Limits for trying the parts of a fix one at a time. */
const MAX_PARTS = 20;
const MAX_PARTS_MS = 90 * 1000;

export interface Claim {
  finding_id: string;
  test_name: string;
}
export interface ClaimResult extends Claim {
  result: Proof["result"];
  detail: string;
}
/** What happened when the parts of the proven fixes were taken out one at a time. */
export interface Parts {
  tried: number;
  total: number;
  /** Changed lines that no proven test of this call needs, as path:first-last. */
  untested: string[];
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

/**
 * Links installed packages into a copy. In a workspace, some of them are links back to folders of the project.
 * Those must lead to the copy, or the test would load the original code and the fix would seem to change nothing.
 */
function linkModules(root: string, dir: string, modules: string, target: string, link: (from: string, to: string) => void): void {
  const entries = readdirSync(modules, { withFileTypes: true }).flatMap((entry) =>
    entry.name.startsWith("@") && entry.isDirectory() ? readdirSync(join(modules, entry.name), { withFileTypes: true }).map((inner) => ({ name: join(entry.name, inner.name), entry: inner })) : [{ name: entry.name, entry }]);
  const own = new Map<string, string>();
  for (const { name, entry } of entries) {
    if (!entry.isSymbolicLink() || !statSync(join(modules, name), { throwIfNoEntry: false })?.isDirectory()) continue;
    const real = realpathSync.native(join(modules, name));
    const rel = relative(root, real);
    if (!isInside(root, real) || rel.split(sep).includes("node_modules")) continue;
    // Build output is not copied. A package that needs it can only be used from its original place.
    const built = readdirSync(real, { withFileTypes: true }).some((e) => e.isDirectory() && !/^(?:\.|node_modules$|coverage$)/.test(e.name) && !lstatSync(join(dir, rel, e.name), { throwIfNoEntry: false }));
    if (!built && lstatSync(join(dir, rel), { throwIfNoEntry: false })) own.set(name, join(dir, rel));
  }
  if (own.size === 0) return link(modules, target);
  mkdirSync(target);
  for (const { name, entry } of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    mkdirSync(dirname(join(target, name)), { recursive: true });
    link(own.get(name) ?? join(modules, name), join(target, name));
  }
}

/** Copies the working tree, links installed packages, and returns how to remove it all safely. */
export function copyTree(root: string, files: string[], parent: string, name: string): { dir: string; links: string[] } {
  const dir = join(parent, name);
  const links: string[] = [];
  const link = (from: string, to: string) => {
    symlinkSync(from, to, "junction");
    links.push(to);
  };
  const now = new Date();
  mkdirSync(dir);
  for (const rel of files) {
    if (!lstatSync(join(root, rel), { throwIfNoEntry: false })?.isFile()) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(join(root, rel), join(dir, rel), constants.COPYFILE_FICLONE); // shares the data where the disk can
    utimesSync(join(dir, rel), now, now); // Windows copies the old time, and build tools would then reuse old results
  }
  for (const manifest of ["package.json", ...files.filter((rel) => rel.endsWith("/package.json"))]) {
    const modules = join(dirname(join(root, manifest)), "node_modules");
    const target = join(dirname(join(dir, manifest)), "node_modules");
    if (!statSync(modules, { throwIfNoEntry: false })?.isDirectory() || lstatSync(target, { throwIfNoEntry: false })) continue;
    linkModules(root, dir, realpathSync.native(modules), target, link);
  }
  for (const manifest of files.filter((rel) => /(^|\/)composer\.json$/.test(rel))) {
    const vendor = join(dirname(join(root, manifest)), "vendor");
    const target = join(dirname(join(dir, manifest)), "vendor");
    if (!lstatSync(join(vendor, "autoload.php"), { throwIfNoEntry: false }) || lstatSync(target, { throwIfNoEntry: false })) continue;
    // Composer's loader finds the project from its own place, so it has to be a copy. The packages can be links.
    mkdirSync(target);
    for (const entry of readdirSync(vendor, { withFileTypes: true })) {
      const from = join(vendor, entry.name);
      if (entry.isDirectory() && entry.name !== "composer" && entry.name !== "bin") link(from, join(target, entry.name));
      else cpSync(from, join(target, entry.name), { recursive: true });
    }
  }
  return { dir, links };
}

const named = (run: TestRun, name: string) => {
  const exact = run.tests.filter((t) => t.name === name);
  if (exact.length > 0) return exact;
  const ends = (whole: string) => [".", " > ", "::"].some((mark) => whole.endsWith(mark + name));
  const partly = run.tests.filter((t) => ends(t.name));
  if (partly.length > 0) return partly;
  // pytest adds the parameters: test_total[2]
  const plain = (t: TestOutcome) => /^([\w.]+)\[.*\]$/s.exec(t.name)?.[1] ?? "";
  return run.tests.filter((t) => plain(t) === name || ends(plain(t)));
};

const readIf = (path: string) => (lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path) : null);

/** True when a fix adds a question like "am I in a test?". Such code can pass the proof and still be broken in production. */
function knowsItIsTested(before: Buffer | null, after: Buffer | null): boolean {
  const asks = /PYTEST_CURRENT_TEST|JEST_WORKER_ID|\bVITEST\b|NODE_TEST_CONTEXT|\btesting\.Testing\(\)|\bcfg!\(test\)|\b(?:NODE|RAILS|RACK|APP)_ENV["'\])]*\s*[!=]==?\s*["']test/g;
  const count = (bytes: Buffer | null) => bytes?.toString("utf8").match(asks)?.length ?? 0;
  return count(after) > count(before);
}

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
export async function proveFixes(options: ProveOptions): Promise<{ results: ClaimResult[]; parts: Parts | null }> {
  const { root, git, ledger, claims, signal } = options;
  let { runner } = options;
  const test = fileInside(root, options.testFile).rel;
  const files = git.files().filter((rel) => !rel.startsWith(".productionize/"));
  if (files.length > MAX_FILES) throw new UserError(`The project has more than ${MAX_FILES} files, too many to copy. Record the finding as fixed_unproven.`);
  let bytes = 0;
  for (const rel of files) bytes += lstatSync(join(root, rel), { throwIfNoEntry: false })?.size ?? 0;
  if (bytes > MAX_BYTES) throw new UserError("The project is larger than 500 MB, too large to copy. Record the finding as fixed_unproven.");

  if (!ledger.hasStart()) throw new UserError("There is no starting point to compare with. Run scan_repo before you change code.");
  const start = ledger.start(git, files);
  const tree = git.tree(start.base);

  /** A file as it was before the fix. When the tests sit in the same file, they stay as they are now. */
  const originalOf = (rel: string): Buffer | null => {
    const original = ledger.original(git, start, tree, rel);
    if (rel !== test || !original) return original;
    const mixed = oldCodeNewTests(original.toString("utf8").replaceAll("\r\n", "\n"), readFileSync(join(root, rel), "utf8").replaceAll("\r\n", "\n"));
    return mixed === null ? original : Buffer.from(mixed);
  };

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
    const fixFiles = finding.files.filter((rel) => !isTest(rel) && (rel !== test || rel.endsWith(".rs"))).sort();
    const changed = fixFiles.filter((rel) => {
      const original = originalOf(rel);
      return (original ? hashOf(original) : null) !== hashFile(root, rel);
    });
    if (changed.length === 0) {
      throw new UserError(`No file of finding ${finding.id} has changed since the start (${finding.files.join(", ")}). Fix it first, or use record_finding to list the files the fix changed.`);
    }
    const key = changed.join("\0");
    if (!groups.has(key)) groups.set(key, { fixFiles: changed, claims: [] });
    groups.get(key)!.claims.push(claim);
  }

  if (groups.size === 0) return { results, parts: null };

  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "productionize-")));
  const scratch = join(temp, "scratch");
  mkdirSync(scratch);
  const links: string[] = [];
  let total = 2 + groups.size * 2;
  let done = 0;
  const once = async (dir: string, names: string[] | null, limit: number, what: string) => {
    if (signal?.aborted) throw new UserError("Cancelled.");
    const run = await runner.run(dir, test, names, scratch, limit, signal);
    options.onProgress?.(++done, total, what);
    return run;
  };
  const pending = [...groups.values()].flatMap((group) => group.claims);

  /** Takes the changed parts out one at a time. A part that no proven test misses is a part nobody has tested. */
  const tryParts = async (fixedDir: string, namesOf: Map<string, string[]>, limit: number, began: number): Promise<Parts | null> => {
    const wins = pending.filter((claim) => results.some((r) => r.result === "proven" && r.finding_id === claim.finding_id && r.test_name === claim.test_name));
    if (wins.length === 0) return null;
    const paths = [...new Set([...groups.values()].filter((group) => group.claims.some((claim) => wins.includes(claim))).flatMap((group) => group.fixFiles))];
    const text = (bytes: Buffer) => bytes.toString("utf8").replaceAll("\r\n", "\n");
    const todo = paths.flatMap((rel) => {
      const before = originalOf(rel);
      const after = readIf(join(fixedDir, rel));
      if (!before || !after) return []; // a whole file that is new or gone
      const { lines, pieces } = codePieces(rel, text(before), text(after));
      return pieces.map((piece) => ({ rel, lines, piece }));
    });
    const mayUntil = Math.min(began + MAX_CALL_MS, Date.now() + MAX_PARTS_MS);
    const unmissed: { rel: string; where: string }[] = [];
    let tried = 0;
    if (todo.length > 1) {
      const wanted = [...new Set(wins.flatMap((claim) => namesOf.get(claim.test_name)!))];
      const copy = copyTree(root, files, temp, "parts");
      links.push(...copy.links);
      total += Math.min(todo.length, MAX_PARTS);
      for (const { rel, lines, piece } of todo.slice(0, MAX_PARTS)) {
        if (Date.now() > mayUntil) break;
        writeFileSync(join(copy.dir, rel), without(lines, piece));
        const run = await once(copy.dir, wanted, limit, "Ran the tests without one part of the fix");
        writeFileSync(join(copy.dir, rel), lines.join("\n"));
        tried++;
        if (wins.every((claim) => combine(named(run, claim.test_name)) === "passed")) {
          unmissed.push({ rel, where: piece.to > piece.from + 1 ? `${rel}:${piece.from + 1}-${piece.to}` : `${rel}:${piece.from + 1}` });
        }
      }
    } else tried = todo.length; // the run without the fix has already shown it
    for (const id of new Set(wins.map((claim) => claim.finding_id))) {
      const finding = ledger.get(id);
      if (finding.proof) ledger.save({ ...finding, proof: { ...finding.proof, untested: unmissed.filter(({ rel }) => Object.hasOwn(finding.proof!.files, rel)).map(({ where }) => where) } });
    }
    return { tried, total: todo.length, untested: untestedLines(root, ledger.all()).filter((where) => paths.includes(where.slice(0, where.lastIndexOf(":")))) };
  };

  try {
    const fixedCopy = copyTree(root, files, temp, "fixed");
    links.push(...fixedCopy.links);
    const began = Date.now();
    let whole = await once(fixedCopy.dir, null, options.timeoutMs, "Ran the test file with the fix");
    let took = Date.now() - began;
    let best = options.runner;
    const works = (run: TestRun) => pending.filter((claim) => ["passed", "skipped"].includes(combine(named(run, claim.test_name)))).length;
    for (const other of options.runner.others ?? []) {
      if (whole.timed_out || works(whole) === pending.length) break;
      runner = other;
      const start = Date.now();
      total++;
      const run = await once(fixedCopy.dir, null, options.timeoutMs, "Started the test file in another way");
      if (works(run) > works(whole)) [whole, took, best] = [run, Date.now() - start, other];
    }
    runner = best;
    // A run that hangs without the fix should cost seconds, so the limit follows the time it really takes.
    const limit = Math.min(options.timeoutMs, Math.max(10_000, 4 * took));
    const names = whole.tests.map((t) => t.name);
    // Test tools select by the full name, and a claim may give only its end.
    const fullNames = new Map<string, string[]>();
    for (const { test_name } of pending) {
      const found = [...new Set(named(whole, test_name).map((t) => t.name))];
      const matches = new Set(found.map((name) => name.replace(/\[.*\]$/, "")));
      fullNames.set(test_name, found.length > 0 ? found : [test_name]);
      if (matches.size === 1 || (matches.size === 0 && whole.timed_out)) continue;
      const listed = names.length > 0 ? ` Tests found: ${names.slice(0, 40).join("; ")}` : ` No test ran. If the project starts its tests in another way, run the test yourself and record the finding as fixed_unproven. End of the output: ${whole.tail.slice(-800)}`;
      throw new UserError(`${matches.size === 0 ? "No test is" : "More than one test is"} called "${test_name}" in ${test}.${listed}`);
    }

    const fixed = [whole];
    if (!whole.timed_out) fixed.push(await once(fixedCopy.dir, [...new Set([...fullNames.values()].flat())], limit, "Ran the named tests with the fix again"));

    let index = 0;
    for (const group of groups.values()) {
      if (Date.now() - began > MAX_CALL_MS) {
        const verdict = { result: "inconclusive" as const, detail: "Not tried: this call used its 10 minutes. Call prove_fix again for these." };
        for (const claim of group.claims) {
          results.push({ ...claim, ...verdict });
          const finding = ledger.get(claim.finding_id);
          if (options.force && finding.proof) ledger.save({ ...finding, proof: { ...finding.proof, ...verdict } });
        }
        continue;
      }
      const copy = copyTree(root, files, temp, `reverted-${index++}`);
      links.push(...copy.links);
      for (const rel of group.fixFiles) {
        const original = originalOf(rel);
        if (original) {
          mkdirSync(dirname(join(copy.dir, rel)), { recursive: true });
          writeFileSync(join(copy.dir, rel), original);
        } else rmSync(join(copy.dir, rel), { force: true });
      }
      const wanted = [...new Set(group.claims.flatMap((claim) => fullNames.get(claim.test_name)!))];
      const shared: TestRun[] = [];
      for (let i = 0; i < 2 && !shared[0]?.timed_out; i++) shared.push(await once(copy.dir, wanted, limit, "Ran the named tests without the fix"));
      for (const claim of group.claims) {
        let reverted = shared;
        // One test that hangs or ends the process hides the ones after it, so give those a run of their own.
        if (wanted.length > 1 && (shared[0]!.timed_out || named(shared[0]!, claim.test_name).length === 0)) {
          reverted = [];
          for (let i = 0; i < 2 && !reverted[0]?.timed_out; i++) reverted.push(await once(copy.dir, fullNames.get(claim.test_name)!, limit, "Ran one test without the fix"));
        }
        let verdict = judge(claim.test_name, fixed, reverted);
        const asks = verdict.result === "proven" && group.fixFiles.find((rel) => knowsItIsTested(originalOf(rel), readIf(join(fixedCopy.dir, rel))));
        if (asks) verdict = { result: "weak", detail: `The fix in ${asks} asks whether it runs inside a test, so the test does not show what happens in production.` };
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
    return { results, parts: await tryParts(fixedCopy.dir, fullNames, limit, began) };
  } finally {
    // Remove the links themselves first, so that nothing can delete the real packages through them.
    for (const link of links) unlinkSync(link);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
