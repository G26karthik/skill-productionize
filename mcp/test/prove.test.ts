import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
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
