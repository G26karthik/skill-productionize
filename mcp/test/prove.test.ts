import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { checkGate, evidenceTable } from "../src/gate.ts";
import { findProgram } from "../src/project.ts";
import { finding, git, project, put, tools } from "./helpers.ts";

// A private temp folder, because other test files run at the same time.
const temp = mkdtempSync(join(tmpdir(), "pz-prove-"));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const BUG = "export const total = (items) => items[0] ?? 0;\n";
const FIX = "export const total = (items) => items.reduce((a, b) => a + b, 0);\n";
const jsTest = (body: string, more = "") => `import assert from "node:assert";\nimport { test } from "node:test";\nimport { total } from "./cart.mjs";\n${more}\ntest("adds all items", ${body});\n`;

async function outcome(t: Parameters<typeof project>[0], testText: string, fix = FIX, timeoutMs?: number) {
  const root = project(t, { "cart.mjs": BUG });
  const kit = tools(root);
  kit.begin();
  kit.ledger.save(finding());
  put(root, { "cart.mjs": fix, "cart.test.mjs": testText });
  const [result] = await kit.prove("cart.test.mjs", "adds all items", timeoutMs);
  return { root, result: result!, ...kit };
}

test("a test that fails without the fix and passes with it is proof", async (t) => {
  const { root, result, ledger } = await outcome(t, jsTest("() => assert.equal(total([1, 2]), 3)"));
  assert.equal(result.result, "proven", result.detail);
  assert.equal(ledger.get("total-is-wrong").proof?.test_name, "adds all items");
  assert.equal(readFileSync(join(root, "cart.mjs"), "utf8"), FIX, "the working tree is untouched");
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith("productionize-")), [], "no temporary copies are left");
});

test("a test that never needed the fix proves nothing", async (t) => {
  const { result } = await outcome(t, jsTest("() => assert.equal(total([]), 0)"));
  assert.equal(result.result, "not_proven");
});

test("a missing import without the fix is not proof", async (t) => {
  const { result } = await outcome(t, jsTest("() => assert.equal(added, 1)", 'import { added } from "./cart.mjs";'), FIX + "export const added = 1;\n");
  assert.equal(result.result, "inconclusive");
});

test("a crash without the fix is only weak evidence", async (t) => {
  const { result } = await outcome(t, jsTest("() => { if (total([1, 2]) !== 3) throw new TypeError('x'); }"));
  assert.equal(result.result, "weak");
});

test("a skipped test proves nothing", async (t) => {
  const { result } = await outcome(t, jsTest("{ skip: true }, () => assert.equal(total([1, 2]), 3)"));
  assert.equal(result.result, "inconclusive");
});

test("a test that changes its mind proves nothing", async (t) => {
  const { result } = await outcome(
    t,
    jsTest("() => { const n = existsSync('n') ? 1 : 0; writeFileSync('n', ''); assert.equal(n, 0); assert.equal(total([1, 2]), 3); }", 'import { existsSync, writeFileSync } from "node:fs";'),
  );
  assert.equal(result.result, "inconclusive", result.detail);
});

test("a test that fails with the fix proves nothing", async (t) => {
  const { result } = await outcome(t, jsTest("() => assert.equal(total([1, 2]), 99)"));
  assert.equal(result.result, "not_proven");
});

test("a hanging test is stopped, with everything it started", async (t) => {
  const beat = join(tmpdir(), `pz-beat-${process.pid}`);
  const child = `setInterval(() => require("fs").writeFileSync(${JSON.stringify(beat)}, String(Date.now())), 50)`;
  const { result } = await outcome(
    t,
    jsTest(`async () => { spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 60000)); assert.ok(total); }`, 'import { spawn } from "node:child_process";'),
    FIX, 3000,
  );
  assert.equal(result.result, "inconclusive");
  await sleep(500);
  const last = readFileSync(beat, "utf8");
  await sleep(500);
  assert.equal(readFileSync(beat, "utf8"), last, "the child process is gone");
});

test("a test that hangs without the fix does not hide the others, and costs seconds", async (t) => {
  const root = project(t, { "cart.mjs": "export const total = (items) => items[0];\nexport const wait = () => new Promise((r) => setTimeout(r, 60_000));\n" });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  ledger.save(finding({ id: "never-returns" }));
  put(root, {
    "cart.mjs": FIX + "export const wait = async () => 1;\n",
    "cart.test.mjs": 'import assert from "node:assert";\nimport { describe, test } from "node:test";\nimport { total, wait } from "./cart.mjs";\ntest("returns (soon)", async () => assert.equal(await wait(), 1));\ndescribe("cart", () => { test("adds", () => assert.equal(total([1, 2]), 3)); test("other", () => {}); });\n',
  });
  const began = Date.now();
  const claims = [{ finding_id: "never-returns", test_name: "returns (soon)" }, { finding_id: "total-is-wrong", test_name: "cart > adds" }];
  const results = await prove("cart.test.mjs", claims, 120_000);
  assert.deepEqual(results.map((r) => r.result), ["inconclusive", "proven"]);
  assert.match(results[0]!.detail, /its own time limit/);
  assert.ok(Date.now() - began < 50_000, `took ${Date.now() - began} ms`);
  const again = Date.now();
  assert.match((await prove("cart.test.mjs", claims.slice(1)))[0]!.detail, /Proven earlier/);
  assert.ok(Date.now() - again < 5000);
});

test("an unknown test name lists the names that exist", async (t) => {
  const root = project(t, { "cart.mjs": BUG });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  put(root, { "cart.mjs": FIX, "cart.test.mjs": jsTest("() => assert.equal(total([1, 2]), 3)") });
  await assert.rejects(prove("cart.test.mjs", "no such test"), /adds all items/);
});

test("nothing can be proven when the finding's files did not change", async (t) => {
  const root = project(t, { "cart.mjs": BUG, "cart.test.mjs": jsTest("() => assert.ok(true)") });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  await assert.rejects(prove("cart.test.mjs", "adds all items"), /has changed since the start/);
});

test("the user's own uncommitted work counts as the starting point", async (t) => {
  const root = project(t, { "cart.mjs": "export const total = () => 'committed';\n" });
  put(root, { "cart.mjs": BUG + "// the user's note\n" });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  put(root, { "cart.mjs": FIX, "cart.test.mjs": jsTest("() => { assert.notEqual(total([1, 2]), 'committed', 'crash'); assert.equal(total([1, 2]), 3); }") });
  const [result] = await prove("cart.test.mjs", "adds all items");
  assert.equal(result!.result, "proven", result!.detail);
});

test("tests do not get the user's secrets, and installed packages survive the clean-up", async (t) => {
  const root = project(t, { "cart.mjs": BUG, "package.json": "{}", ".gitignore": "node_modules\n.env\n" });
  put(root, { ".env": "KEY=1", "node_modules/dep/index.js": "module.exports = 7;", "node_modules/dep/package.json": '{"name":"dep"}' });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  process.env.PZ_SECRET = "s3cret";
  t.after(() => delete process.env.PZ_SECRET);
  put(root, {
    "cart.mjs": FIX,
    "cart.test.mjs": jsTest("() => { if (process.env.PZ_SECRET || existsSync('.env') || dep !== 7) throw new Error('leak'); assert.equal(total([1, 2]), 3); }", 'import { existsSync } from "node:fs";\nimport dep from "dep";'),
  });
  const [result] = await prove("cart.test.mjs", "adds all items");
  assert.equal(result!.result, "proven", result!.detail);
  assert.ok(existsSync(join(root, "node_modules/dep/index.js")), "the real packages are still there");
});

test("fixes to different files are tested one at a time", async (t) => {
  const root = project(t, { "cart.mjs": BUG, "tax.mjs": "export const tax = () => 0;\n" });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding());
  ledger.save(finding({ id: "tax-is-zero", files: ["tax.mjs"] }));
  put(root, {
    "cart.mjs": FIX, "tax.mjs": "export const tax = (n) => n / 10;\n",
    "cart.test.mjs": jsTest("() => assert.equal(total([1, 2]), 3)", 'import { tax } from "./tax.mjs";\ntest("taxes", () => assert.equal(tax(10), 1));'),
  });
  const results = await prove("cart.test.mjs", [
    { finding_id: "total-is-wrong", test_name: "adds all items" }, { finding_id: "tax-is-zero", test_name: "taxes" }, { finding_id: "tax-is-zero", test_name: "adds all items" },
  ]);
  assert.deepEqual(results.map((r) => r.result).sort(), ["not_proven", "proven", "proven"]);
  assert.equal(ledger.get("tax-is-zero").proof?.test_name, "taxes", "the weaker claim did not replace the proof");
});

test("python: assertion, crash and missing import are told apart", async (t) => {
  const root = project(t, { "cart.py": "def total(items):\n    return items[0]\n" });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding({ files: ["cart.py"] }));
  put(root, {
    "cart.py": "def total(items):\n    return sum(items)\n\ndef added():\n    return 1\n",
    "tests/test_cart.py": "import unittest\nimport cart\n\nclass CartTest(unittest.TestCase):\n    def test_sum(self):\n        self.assertEqual(cart.total([1, 2]), 3)\n\n    def test_empty(self):\n        self.assertEqual(cart.total([]), 0)\n\n    @unittest.skip('no')\n    def test_skipped(self):\n        pass\n",
    "tests/test_new.py": "import unittest\nfrom cart import added\n\nclass NewTest(unittest.TestCase):\n    def test_new(self):\n        self.assertEqual(added(), 1)\n",
  });
  const claim = (test_name: string) => ({ finding_id: "total-is-wrong", test_name });
  const results = await prove("tests/test_cart.py", [claim("CartTest.test_sum"), claim("test_empty"), claim("test_skipped")]);
  assert.deepEqual(results.map((r) => r.result), ["proven", "weak", "inconclusive"]);
  assert.equal((await prove("tests/test_new.py", "test_new"))[0]!.result, "inconclusive");
});

test("a checkout with Windows line endings is not a change", (t) => {
  const root = project(t, { "cart.mjs": BUG });
  writeFileSync(join(root, "cart.mjs"), BUG.replaceAll("\n", "\r\n"));
  assert.deepEqual(tools(root).begin().dirty, {});
  git(root, "status");
});

test("changed lines that no test needs are named, until some proof needs them", async (t) => {
  const root = project(t, { "cart.mjs": "export const total = (items) => items[0];\n\n// old note\n\nexport const tax = () => 0;\n\nexport const label = () => 'a';\n" });
  const { begin, ledger, repo, proveAll } = tools(root);
  begin();
  ledger.save(finding());
  ledger.save(finding({ id: "tax-is-zero" }));
  put(root, {
    "cart.mjs": FIX + "\n// new note\n\nexport const tax = (n) => n / 10;\n\nexport const label = () => 'b';\n",
    "cart.test.mjs": jsTest("() => assert.equal(total([1, 2]), 3)"),
    "tax.test.mjs": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { tax } from "./cart.mjs";\ntest("taxes", () => assert.equal(tax(10), 1));\n',
  });
  const first = await proveAll("cart.test.mjs", "adds all items");
  assert.deepEqual(first.parts, { tried: 3, total: 3, untested: ["cart.mjs:5", "cart.mjs:7"] }, "the changed comment does not count");
  const second = await proveAll("tax.test.mjs", [{ finding_id: "tax-is-zero", test_name: "taxes" }]);
  assert.deepEqual(second.parts?.untested, ["cart.mjs:7"]);
  assert.deepEqual(checkGate(root, repo, ledger).untested_lines, ["cart.mjs:7"]);
  assert.match(evidenceTable(checkGate(root, repo, ledger)), /no proof needs: cart\.mjs:7\./);
});

test("a fix that asks whether it is being tested is only weak evidence", async (t) => {
  const { result } = await outcome(t, jsTest("() => assert.equal(total([1, 2]), 3)"), "export const total = (items) => (process.env.NODE_ENV === 'test' ? 3 : items[0]);\n");
  assert.equal(result.result, "weak", result.detail);
  assert.match(result.detail, /cart\.mjs asks/);
});

test("rust: unit tests inside the fixed file stay when the fix is taken out", async (t) => {
  if (!findProgram(tmpdir(), "cargo")) return t.skip("cargo is not installed");
  const code = (body: string, label: string, tests: string) => `pub fn total(items: &[i32]) -> i32 {\n    ${body}\n}\n\npub fn label() -> &'static str { "${label}" } // '{'\n${tests}`;
  const block = (more: string) => `\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn one() { assert_eq!(total(&[1]), 1); }\n${more}}\n`;
  const root = project(t, { "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n', "src/lib.rs": code("items[0]", "a", block("")) });
  const { begin, ledger, proveAll } = tools(root);
  begin();
  ledger.save(finding({ files: ["src/lib.rs"] }));
  put(root, { "src/lib.rs": code("items.iter().sum()", "b", block("\n    #[test]\n    fn two() { assert_eq!(total(&[1, 2]), 3); }\n\n    #[test]\n    fn none() { assert_eq!(total(&[]), 0); }\n")) });
  const { results, parts } = await proveAll("src/lib.rs", ["two", "none", "one"].map((test_name) => ({ finding_id: "total-is-wrong", test_name })), 240_000);
  assert.deepEqual(results.map((r) => r.result), ["proven", "weak", "not_proven"], JSON.stringify(results));
  assert.deepEqual(parts?.untested, ["src/lib.rs:5"]);
});

test("in a workspace, the fixed package is the one that runs", async (t) => {
  const root = project(t, {
    ".gitignore": "node_modules\ndist\n", "package.json": '{"workspaces":["packages/*"]}',
    "packages/cart/package.json": '{"name":"@shop/cart","type":"module","exports":"./index.js"}', "packages/cart/index.js": BUG,
    "packages/built/package.json": '{"name":"built","type":"module","exports":"./dist/index.js"}',
    "packages/app/package.json": '{"name":"app","type":"module"}',
  });
  put(root, { "node_modules/dep/index.js": "module.exports = 7;", "packages/built/dist/index.js": "export default 1;" });
  mkdirSync(join(root, "node_modules/@shop"));
  symlinkSync(join(root, "packages/cart"), join(root, "node_modules/@shop/cart"), "junction");
  symlinkSync(join(root, "packages/built"), join(root, "node_modules/built"), "junction");
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding({ files: ["packages/cart/index.js"] }));
  put(root, {
    "packages/cart/index.js": FIX,
    "packages/app/cart.test.js": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport dep from "dep";\nimport built from "built";\nimport { total } from "@shop/cart";\ntest("adds", () => { if (dep !== 7 || built !== 1) throw new Error("wrong package"); assert.equal(total([1, 2]), 3); });\n',
  });
  const [result] = await prove("packages/app/cart.test.js", "adds");
  assert.equal(result!.result, "proven", result!.detail);
  assert.ok(existsSync(join(root, "packages/built/dist/index.js")) && existsSync(join(root, "node_modules/@shop/cart/index.js")), "the clean-up followed no link");
});

test("python: code under src and in other installed folders is the copy, not the original", async (t) => {
  const root = project(t, { "src/cart/__init__.py": "def total(items):\n    return items[0]\n", "libs/tax/tax.py": "def tax(n):\n    return 0\n" });
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding({ files: ["src/cart/__init__.py"] }));
  ledger.save(finding({ id: "tax-is-zero", files: ["libs/tax/tax.py"] }));
  put(root, {
    "src/cart/__init__.py": "def total(items):\n    return sum(items)\n", "libs/tax/tax.py": "def tax(n):\n    return n / 10\n",
    "tests/test_cart.py": "import unittest\nfrom cart import total\nfrom tax import tax\n\nclass T(unittest.TestCase):\n    def test_sum(self):\n        self.assertEqual(total([1, 2]), 3)\n    def test_tax(self):\n        self.assertEqual(tax(10), 1)\n",
  });
  // An editable install adds the original folders to the path, through a file in site-packages.
  const exe = findProgram(root, "python3", "python")!;
  execFileSync(exe, ["-m", "venv", "--without-pip", join(root, ".venv")]);
  const site = execFileSync(join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"), ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).trim();
  writeFileSync(join(site, "app.pth"), [join(root, "src"), join(root, "libs", "tax")].join("\n") + "\n");
  writeFileSync(join(root, ".git/info/exclude"), ".venv\n");
  const results = await prove("tests/test_cart.py", [{ finding_id: "total-is-wrong", test_name: "test_sum" }, { finding_id: "tax-is-zero", test_name: "test_tax" }]);
  assert.deepEqual(results.map((r) => r.result), ["proven", "proven"], JSON.stringify(results));
});

/** Bug, start, fix and test in a package of a larger repository. */
async function inPackage(t: Parameters<typeof project>[0], base: Record<string, string>, change: Record<string, string>, source: string, testFile: string, name: string, setup?: (root: string) => void) {
  const root = project(t, { ".gitignore": "node_modules\n.venv\n", ...base });
  setup?.(root);
  const { begin, ledger, prove } = tools(root);
  begin();
  ledger.save(finding({ files: [source] }));
  put(root, change);
  return (await prove(testFile, name))[0]!;
}

test("a package of a larger repository is tested from its own folder", async (t) => {
  const js = await inPackage(t, { "package.json": "{}", "packages/api/package.json": '{"name":"api"}', "packages/api/data.json": "[1,2]", "packages/api/cart.mjs": BUG }, {
    "packages/api/cart.mjs": FIX,
    "packages/api/test/cart.test.mjs": 'import assert from "node:assert";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\nimport { total } from "../cart.mjs";\ntest("adds", () => assert.equal(total(JSON.parse(readFileSync("data.json", "utf8"))), 3));\n',
  }, "packages/api/cart.mjs", "packages/api/test/cart.test.mjs", "adds");
  assert.equal(js.result, "proven", js.detail);
  const py = await inPackage(t, { "backend/requirements.txt": "", "backend/data.json": "[1, 2]", "backend/app.py": "def total(items):\n    return items[0]\n" }, {
    "backend/app.py": "def total(items):\n    return sum(items)\n",
    "backend/tests/test_app.py": "import json, unittest\nfrom app import total\nclass T(unittest.TestCase):\n    def test_adds(self):\n        with open('data.json') as f:\n            self.assertEqual(total(json.load(f)), 3)\n",
  }, "backend/app.py", "backend/tests/test_app.py", "test_adds");
  assert.equal(py.result, "proven", py.detail);
});

test("a test that runs from the top is run from there, whatever lies in the folders below", async (t) => {
  const read = 'import assert from "node:assert";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\nimport { total } from "./cart.mjs";\ntest("adds", () => assert.equal(total(JSON.parse(readFileSync("fixtures/x.json", "utf8"))), 3));\n';
  const js = await inPackage(t, { "package.json": '{"scripts":{"test":"node --test"}}', "fixtures/x.json": "[1,2]", "packages/a/package.json": '{"name":"a","scripts":{}}', "packages/a/cart.mjs": BUG }, { "packages/a/cart.mjs": FIX, "packages/a/cart.test.mjs": read }, "packages/a/cart.mjs", "packages/a/cart.test.mjs", "adds");
  assert.equal(js.result, "proven", js.detail);
  const py = await inPackage(t, { "pyproject.toml": "", "data/x.json": "[1, 2]", "tests/requirements.txt": "", "app.py": "def total(items):\n    return items[0]\n" }, {
    "app.py": "def total(items):\n    return sum(items)\n",
    "tests/test_app.py": "import json, unittest\nfrom app import total\nclass T(unittest.TestCase):\n    def test_adds(self):\n        with open('data/x.json') as f:\n            self.assertEqual(total(json.load(f)), 3)\n",
  }, "app.py", "tests/test_app.py", "test_adds");
  assert.equal(py.result, "proven", py.detail);
});

test("pytest: a conftest at the top still counts for a package below", async (t) => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", "import pytest"]).status !== 0) return t.skip("no pytest");
  const app = "def total(items):\n    return items[0]\n";
  const base = { "conftest.py": "import pytest\n@pytest.fixture\ndef two(): return 2\n", "services/api/requirements.txt": "", "services/api/app.py": app, "services/api/n.txt": "1" };
  const fix = app.replace("items[0]", "sum(items)");
  for (const one of ["1", "int(open('n.txt').read())"]) {
    const result = await inPackage(t, base, { "services/api/app.py": fix, "services/api/tests/test_app.py": "from app import total\ndef test_adds(two):\n    assert total([" + one + ", two]) == 3\n", "services/api/tests/conftest.py": "import os, sys\nsys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))\n" }, "services/api/app.py", "services/api/tests/test_app.py", "test_adds");
    assert.equal(result.result, "proven", result.detail);
  }
});

test("pytest: a failed setup is not proof, and a test with parameters has a plain name", async (t) => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", "import pytest"]).status !== 0) return t.skip("no pytest");
  const base = { "app.py": "def total(items):\n    return items[0]\n" };
  const fix = "def total(items):\n    return sum(items)\n";
  const setup = await inPackage(t, base, { "app.py": fix, "test_app.py": "import pytest\nfrom app import total\n@pytest.fixture\ndef ready():\n    assert total([1, 2]) == 3\ndef test_adds(ready):\n    pass\n" }, "app.py", "test_app.py", "test_adds");
  assert.equal(setup.result, "weak", setup.detail);
  const many = await inPackage(t, base, { "app.py": fix, "test_app.py": "import pytest\nfrom app import total\n@pytest.mark.parametrize('n', [2, 3])\ndef test_adds(n):\n    assert total([1, n]) == 1 + n\n" }, "app.py", "test_app.py", "test_adds");
  assert.equal(many.result, "proven", many.detail);
});

test("pytest tests without pytest get a message that says so", async (t) => {
  const python = process.platform === "win32" ? "python" : "python3";
  await assert.rejects(
    inPackage(t, { "app.py": "x = 1\n" }, { "app.py": "x = 2\n", "test_app.py": "from app import x\ndef test_x():\n    assert x == 2\n" }, "app.py", "test_app.py", "test_x", (root) => {
      assert.equal(spawnSync(python, ["-m", "venv", "--without-pip", join(root, ".venv")]).status, 0);
    }),
    /pytest is not installed/,
  );
});
