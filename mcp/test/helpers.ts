import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { Git } from "../src/git.ts";
import { Ledger, type Finding } from "../src/ledger.ts";
import { proveFixes, type Claim } from "../src/prove.ts";
import { runnerFor } from "../src/runner.ts";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function put(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

/** A committed project in a folder with a space in its name, as on many real machines. */
export function project(t: TestContext, files: Record<string, string>): string {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "pz test-")));
  const root = join(parent, "my app");
  mkdirSync(root);
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  put(root, files);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  return root;
}

export const finding = (over: Partial<Finding> = {}): Finding => ({
  schema: 1, id: "total-is-wrong", source: "review", title: "Total is wrong", trigger: "Two items", outcome: "Customer pays too little", severity: "high", files: ["cart.mjs"], status: "open", ...over,
});

export function tools(root: string) {
  const repo = Git.open(root)!;
  const ledger = new Ledger(root);
  const begin = () => ledger.start(repo, repo.files());
  const proveAll = async (testFile: string, claims: Claim[] | string, timeoutMs = 60_000) =>
    proveFixes({ root, git: repo, ledger, runner: runnerFor(root, repo, testFile), testFile, timeoutMs, claims: typeof claims === "string" ? [{ finding_id: "total-is-wrong", test_name: claims }] : claims });
  const prove = async (...args: Parameters<typeof proveAll>) => (await proveAll(...args)).results;
  return { repo, ledger, begin, prove, proveAll };
}
