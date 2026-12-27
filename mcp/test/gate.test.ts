import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkGate } from "../src/gate.ts";
import { Git } from "../src/git.ts";
import { Ledger } from "../src/ledger.ts";
import { fileInside } from "../src/project.ts";
import { runnerFor } from "../src/runner.ts";
import { recordCandidates, scan } from "../src/scan.ts";
import { finding, git, project, put, tools } from "./helpers.ts";

const APP = "export const total = (items) => items[0];\n";
const TEST = 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { total } from "./cart.mjs";\ntest("adds", () => {\n  assert.equal(total([1]), 1);\n  assert.equal(total([1, 2]), 3);\n});\n';
const FIX = "export const total = (items) => items.reduce((a, b) => a + b, 0);\n";

async function proven(t: Parameters<typeof project>[0]) {
  const root = project(t, { "cart.mjs": APP });
  const kit = tools(root);
  kit.begin();
  kit.ledger.save(finding());
  put(root, { "cart.mjs": FIX, "cart.test.mjs": TEST });
  await kit.prove("cart.test.mjs", "adds");
  return { root, gate: () => checkGate(root, kit.repo, kit.ledger), ...kit };
}

test("a proven fix passes, and any later edit makes the proof stale", async (t) => {
  const { root, gate } = await proven(t);
  assert.equal(gate().gate, "passed", JSON.stringify(gate(), null, 1));
  put(root, { "cart.mjs": FIX + "export const x = 1;\n" });
  assert.deepEqual([gate().gate, gate().counts], ["blocked", { stale_proof: 1 }]);
  put(root, { "cart.mjs": FIX, "cart.test.mjs": TEST.replace("3", "1 + 2") });
  assert.equal(gate().counts.stale_proof, 1);
});

test("an empty ledger does not pass", (t) => {
  const root = project(t, { "a.md": "x" });
  tools(root).begin();
  assert.equal(checkGate(root, Git.open(root), new Ledger(root)).gate, "incomplete");
});

test("deleted tests, dropped assertions, skips and unexplained edits are reported", async (t) => {
  const root = project(t, { "cart.mjs": APP, "a.test.mjs": "assert(1);\nassert(2);\n", "b.test.mjs": "assert(1);\n", "c.mjs": "1;\n", "mine.mjs": "1;\n" });
  put(root, { "mine.mjs": "2;\n" }); // the user's edit from before the run
  const { begin, ledger, repo } = tools(root);
  begin();
  ledger.save(finding({ status: "dismissed", severity: "low", reason: "x" }));
  put(root, { "a.test.mjs": "assert(1);\ntest.skip('later');\n", "c.mjs": "1; // eslint-disable-line\n" });
  rmSync(join(root, "b.test.mjs"));
  const gate = checkGate(root, repo, ledger);
  assert.equal(gate.gate, "blocked");
  assert.deepEqual(gate.unexplained_changes, ["c.mjs"]);
  assert.deepEqual(gate.weakened_checks.map((w) => w.split(":")[0]).sort(), ["a.test.mjs", "a.test.mjs", "b.test.mjs", "c.mjs"]);
});

test("moving HEAD does not hide a change", async (t) => {
  const { root, gate } = await proven(t);
  put(root, { "other.mjs": "1;\n" });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "sneaky");
  assert.deepEqual(gate().unexplained_changes, ["other.mjs"]);
});

test("a serious finding cannot be waved away without a person", (t) => {
  const root = project(t, { "cart.mjs": APP });
  const { begin, ledger, repo } = tools(root);
  begin();
  for (const status of ["dismissed", "needs_human", "open"] as const) {
    ledger.save(finding({ status, reason: "x" }));
    assert.equal(checkGate(root, repo, ledger).gate, "blocked", status);
  }
});

test("scan candidates must be judged; removing the pattern settles only rules that are the whole defect", (t) => {
  const root = project(t, { "a.py": 'import os\nK = os.environ.get("API_KEY", "dev")\nr = requests.get(u)\n' });
  const { begin, ledger, repo } = tools(root);
  begin();
  assert.equal(recordCandidates(ledger, scan(root, repo)), 2);
  assert.equal(recordCandidates(ledger, scan(root, repo)), 0, "a second scan adds nothing");
  assert.equal(checkGate(root, repo, ledger).counts.unjudged, 2);
  put(root, { "a.py": 'import os\nK = os.environ["API_KEY"]\nr = get(u)\n' });
  assert.deepEqual(checkGate(root, repo, ledger).counts, { settled_by_scan: 1, unproven: 1 });
});

test("a candidate keeps its ID when lines above it move", (t) => {
  const root = project(t, { "a.py": "r = requests.get(u)\n" });
  const first = scan(root, Git.open(root)).candidates[0]!;
  put(root, { "a.py": "# note\n\nr = requests.get(u)\n" });
  const second = scan(root, Git.open(root)).candidates[0]!;
  assert.deepEqual([second.id, second.line], [first.id, 3]);
});

test("only new migrations are flagged", (t) => {
  const files = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`migrations/00${n}.sql`, "ALTER TABLE t DROP COLUMN c;"]));
  assert.deepEqual(scan(project(t, files), null).candidates.map((c) => c.file), ["migrations/003.sql", "migrations/004.sql", "migrations/005.sql"]);
});

test("a damaged ledger is an error, never an empty one", (t) => {
  const root = project(t, { "cart.mjs": APP });
  const { ledger } = tools(root);
  ledger.save(finding());
  const path = join(root, ".productionize/findings/total-is-wrong.json");
  const good = readFileSync(path, "utf8");
  for (const [text, message] of [
    ["<<<<<<< HEAD\n" + good, /merge conflict/], ["{", /not valid JSON/], [good.replace('"schema": 1', '"schema": 2'), /newer version/], [good.replace("total-is-wrong", "other-id"), /different ID/], [good.replace('"high"', '"huge"'), /not a valid record/],
  ] as const) {
    writeFileSync(path, text);
    assert.throws(() => ledger.all(), message);
  }
});

test("a forged proof fools the ledger but not a rerun, which is what CI does", async (t) => {
  const { root, ledger, gate } = await proven(t);
  const { proof } = ledger.get("total-is-wrong");
  put(root, { "cart.test.mjs": TEST.replace("assert.equal(total([1, 2]), 3);", "") });
  const { hashFile } = await import("../src/ledger.ts");
  ledger.save(finding({ proof: { ...proof!, test_hash: hashFile(root, "cart.test.mjs")! } }));
  assert.equal(gate().counts.proven, 1);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "forged");
  const cli = fileURLToPath(new URL("../dist/productionize.mjs", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "gate", "--json", "--root", root, "--base", "HEAD~1", ...args], { encoding: "utf8" });
  assert.equal(run("--rerun-proofs").status, 3, "running tests needs --allow-run");
  const rerun = run("--rerun-proofs", "--allow-run");
  assert.equal(rerun.status, 1, rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).counts.proven, undefined);
});

test("a hostile repository cannot run programs or reach outside through read-only steps", (t) => {
  const root = project(t, { "a.py": "x = 1\n", ".gitattributes": "*.py filter=evil diff=evil\n" });
  const mark = join(root, "..", "pwned");
  const evil = `"${process.execPath.replaceAll("\\", "/")}" -e "require('fs').writeFileSync('${mark.replaceAll("\\", "/")}','')"`;
  for (const key of ["core.fsmonitor", "filter.evil.clean", "filter.evil.smudge", "diff.evil.textconv", "diff.external"]) execFileSync("git", ["config", key, evil], { cwd: root });
  execFileSync("git", ["config", "core.hooksPath", "hooks"], { cwd: root });
  mkdirSync(join(root, "hooks"));
  // From here on, a plain "git" may start the planted file on Windows. The server must not.
  put(root, { "a.py": "x = 2\n", "hooks/post-index-change": `#!/bin/sh\n${evil}\n`, "git.exe": "not a program", git: "#!/bin/sh\n" });
  const path = process.env.PATH;
  process.env.PATH = root + (process.platform === "win32" ? ";" : ":") + path;
  t.after(() => (process.env.PATH = path));
  const { begin, ledger, repo } = tools(root);
  begin();
  scan(root, repo);
  checkGate(root, repo, ledger);
  assert.throws(() => readFileSync(mark), /ENOENT/, "no configured program ran");
});

test("paths and links cannot leave the project", (t) => {
  const root = project(t, { "a.py": "x = 1\n" });
  put(join(root, ".."), { "secret/s.py": "r = requests.get(u)\n" });
  symlinkSync(join(root, "..", "secret"), join(root, "linked"), "junction");
  const repo = Git.open(root)!;
  assert.throws(() => fileInside(root, "../secret/s.py"), /Outside the project/);
  assert.throws(() => fileInside(root, "linked/s.py"), /Outside the project/);
  assert.throws(() => runnerFor(root, repo, "linked/s.py"), /Outside the project/);
  assert.throws(() => scan(root, repo, "../secret"), /inside the project/);
  assert.deepEqual(scan(root, null).candidates, []);
  assert.throws(() => repo.commit("--output=x"), /Not a valid git ref/);
  symlinkSync(join(root, "..", "secret"), join(root, ".productionize"), "junction");
  assert.throws(() => new Ledger(root).save(finding()), /normal folder/);
});

test("tests that were gutted or switched off are reported", (t) => {
  const js = "test('a', () => {\n  assert.equal(f(), 1);\n});\n";
  const py = "def test_a():\n    assert f() == 1\n";
  const root = project(t, { "a.test.mjs": js, "b.test.mjs": js, "c.test.mjs": js, "test_d.py": py });
  const { begin, ledger, repo } = tools(root);
  begin();
  put(root, { "a.test.mjs": js.replace("assert", "// assert"), "b.test.mjs": js.replace("test(", "test.only("), "c.test.mjs": js.replace("'a', ", "'a', { skip: true }, "), "test_d.py": 'def test_a():\n    x = """\n    assert f() == 1\n    """\n' });
  assert.deepEqual(checkGate(root, repo, ledger).weakened_checks.map((w) => w.split(":")[0]).sort(), ["a.test.mjs", "b.test.mjs", "c.test.mjs", "test_d.py"]);
});

test("an option called skip in ordinary code is not a skipped test", (t) => {
  const root = project(t, { "a.js": "x();\n" });
  const { begin, ledger, repo } = tools(root);
  begin();
  put(root, { "a.js": "x();\nexport const q = useQuery(Q, { skip: true });\n" });
  assert.deepEqual(checkGate(root, repo, ledger).weakened_checks, []);
});

test("source in folders called env or build is scanned, build output is not", (t) => {
  const code = "r = requests.get(u)\n";
  const js = "await fetch(url);\n";
  const files = { "src/env/config.py": code, "src/commands/build/index.js": js, "src/ABTest.js": js, "build/out.js": js, "src/node_modules/x.js": js, "src/CartTest.java": "HttpClient.newHttpClient();", "env/lib/x.py": code };
  const root = project(t, files);
  assert.deepEqual(scan(root, Git.open(root)).candidates.map((c) => c.file).sort(), ["src/ABTest.js", "src/commands/build/index.js", "src/env/config.py"]);
});

test("a Python environment that came with the repository is not run", (t) => {
  const inside = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
  const root = project(t, { "api/test_a.py": "", ["api/.VENV/" + inside]: "x" });
  put(root, { ["api/.venv/" + inside]: "x" });
  assert.ok(!runnerFor(root, Git.open(root)!, "api/test_a.py").exe.startsWith(root));
  const own = project(t, { "api/test_a.py": "", ".gitignore": ".venv\n" });
  put(own, { ["api/.venv/" + inside]: "x" });
  assert.equal(runnerFor(own, Git.open(own)!, "api/test_a.py").exe, join(own, "api/.venv", inside), "the user's own is used, also below the top");
});
