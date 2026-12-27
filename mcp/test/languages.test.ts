import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readGo, readJunit, readRust, readTrx } from "../src/adapters.ts";
import { findOnPath, findProgram } from "../src/project.ts";
import { finding, project, put, tools } from "./helpers.ts";

/*
 * The same project in every language: total() ignores all items but the first, and crashes on none.
 * The fix also changes label(), which no test looks at. Every test tool has to tell four things apart:
 * a failed assertion, a crash, a skipped test, and a changed line that nothing tests.
 */
interface Language {
  name: string;
  /** Null when the tool is not on this machine. */
  tool: () => string | null;
  source: string;
  bug: string;
  fix: string;
  testFile: string;
  test: string;
  extra?: Record<string, string>;
  adds: string;
  empty: string;
  skipped: string;
  more?: string[];
  /** Fetches packages. Only in CI. */
  prepare?: string[][];
  setup?: (root: string) => void;
}

const here = fileURLToPath(new URL("..", import.meta.url));
const root = process.platform === "win32" ? "Z:\\none" : "/none";
const unix = process.platform !== "win32";
// Fetching packages is left to the Linux and macOS jobs, where the tools are plain programs.
const offline = !process.env.CI || !unix;
const linkModules = (dir: string) => symlinkSync(join(here, "node_modules"), join(dir, "node_modules"), "junction");
const JS_BUG = "export const total = (items) => items[0].price;\n\nexport const label = () => 'a';\n";
const JS_FIX = "export const total = (items) => items.reduce((sum, item) => sum + item.price, 0);\n\nexport const label = () => 'b';\n";
const JS_TEST = "describe('cart (new)', () => {\n  test('adds [all]', () => expect(total([{ price: 1 }, { price: 2 }])).toBe(3));\n  test('empty', () => expect(total([])).toBe(0));\n  test.skip('later', () => {});\n});\n";
const JAVA_BUG = "package shop;\n\nclass Cart {\n  static int total(int... items) {\n    return items[0];\n  }\n\n  static String label() {\n    return \"a\";\n  }\n}\n";
const JAVA_FIX = JAVA_BUG.replace("return items[0];", "return java.util.Arrays.stream(items).sum();").replace('"a"', '"b"');
const JAVA_TEST =
  'package shop;\n\nimport static org.junit.jupiter.api.Assertions.assertEquals;\nimport org.junit.jupiter.api.*;\n\nclass CartTest {\n  @Test void adds() { assertEquals(3, Cart.total(1, 2)); }\n  @Test void empty() { assertEquals(0, Cart.total()); }\n  @Test @Disabled void later() {}\n}\n';
const JAVA = { bug: JAVA_BUG, fix: JAVA_FIX, source: "src/main/java/shop/Cart.java", testFile: "src/test/java/shop/CartTest.java", test: JAVA_TEST, adds: "adds", empty: "CartTest.empty", skipped: "later" };
const RUST_BUG = '#[cfg(test)]\nmod tests;\n\npub fn total(items: &[i32]) -> i32 {\n    items[0]\n}\n\npub fn label() -> &\'static str {\n    "a"\n}\n';
const RUST_FIX = RUST_BUG.replace("items[0]", "items.iter().sum()").replace('"a"', '"b"');
const RUST_TESTS = '#[test]\nfn adds() {\n    assert!(total(&[1, 2]) == 3, "wrong total");\n}\n\n#[test]\nfn empty() {\n    assert_eq!(total(&[]), 0);\n}\n\n#[test]\n#[ignore]\nfn later() {}\n';
const RUST = { bug: RUST_BUG, fix: RUST_FIX, source: "src/lib.rs", adds: "adds", empty: "empty", skipped: "later", tool: () => findProgram(root, "cargo") };
const CARGO = '[package]\nname = "cart"\nversion = "0.1.0"\nedition = "2021"\n';

const LANGUAGES: Language[] = [
  { name: "Jest", tool: () => process.execPath, source: "cart.js", bug: JS_BUG.replaceAll("export const ", "exports."), fix: JS_FIX.replaceAll("export const ", "exports."), testFile: "cart.test.js", test: "const { total } = require('./cart');\n" + JS_TEST, extra: { "package.json": "{}", ".gitignore": "node_modules\n" }, setup: linkModules, adds: "cart (new) > adds [all]", empty: "empty", skipped: "later" },
  { name: "Vitest", tool: () => process.execPath, source: "cart.ts", bug: JS_BUG.replace("(items)", "(items: any[])"), fix: JS_FIX.replace("(items)", "(items: any[])"), testFile: "cart.test.ts", test: 'import { describe, expect, test } from "vitest";\nimport { total } from "./cart";\n' + JS_TEST, extra: { "package.json": "{}", ".gitignore": "node_modules\n" }, setup: linkModules, adds: "adds [all]", empty: "empty", skipped: "later" },
  {
    name: "Go", tool: () => findProgram(root, "go"), source: "shop/cart.go", testFile: "shop/cart_test.go", extra: { "go.mod": "module example.test/shop\n\ngo 1.21\n" },
    bug: 'package shop\n\nfunc Total(items []int) int {\n\treturn items[0]\n}\n\nfunc Label() string {\n\treturn "a"\n}\n',
    fix: 'package shop\n\nfunc Total(items []int) int {\n\tsum := 0\n\tfor _, item := range items {\n\t\tsum += item\n\t}\n\treturn sum\n}\n\nfunc Label() string {\n\treturn "b"\n}\n',
    test: 'package shop\n\nimport "testing"\n\nfunc TestEmpty(t *testing.T) {\n\tif got := Total(nil); got != 0 {\n\t\tt.Fatalf("got %d", got)\n\t}\n}\n\nfunc TestAdds(t *testing.T) {\n\tif got := Total([]int{1, 2}); got != 3 {\n\t\tt.Errorf("got %d, want 3", got)\n\t}\n}\n\nfunc TestTable(t *testing.T) {\n\tt.Run("two items", func(t *testing.T) {\n\t\tif Total([]int{2, 2}) != 4 {\n\t\t\tt.Error("wrong")\n\t\t}\n\t})\n}\n\nfunc TestLater(t *testing.T) { t.Skip("later") }\n',
    adds: "TestAdds", empty: "TestEmpty", skipped: "TestLater", more: ["TestTable/two_items", "TestTable"],
  },
  { ...RUST, name: "Rust, tests folder", testFile: "tests/cart.rs", test: "use cart::total;\n\n" + RUST_TESTS, extra: { "Cargo.toml": CARGO, "src/tests.rs": "" } },
  { ...RUST, name: "Rust, unit tests", testFile: "src/tests.rs", test: "use super::total;\n\n" + RUST_TESTS, extra: { "Cargo.toml": CARGO, "src/tests.rs": "" }, adds: "tests::adds" },
  {
    ...JAVA, name: "Maven", tool: () => findOnPath(root, unix ? "mvn" : "mvn.cmd"), prepare: [["mvn", "-B", "-q", "-DskipTests=false", "test", "-Dmaven.test.failure.ignore=true"]],
    extra: { ".gitignore": "target\n", "pom.xml": '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>shop</groupId><artifactId>shop</artifactId><version>1</version><properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>JUPITER</version><scope>test</scope></dependency></dependencies><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><version>SUREFIRE</version></plugin><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.14.1</version></plugin></plugins></build></project>\n' },
  },
  {
    ...JAVA, name: "Gradle", tool: () => (process.env.GRADLE_WRAPPER ? findProgram(root, "java") : unix ? findOnPath(root, "gradle") : null), prepare: [["gradle", "test", "--continue"]],
    test: JAVA_TEST.replace("jupiter.api.Assertions", "Assert").replace("jupiter.api.*", "*").replace("@Disabled", "@Ignore").replaceAll("void", "public void").replace("class CartTest", "public class CartTest"),
    setup: (dir) => { if (process.env.GRADLE_WRAPPER) cpSync(process.env.GRADLE_WRAPPER, join(dir, "gradle/wrapper"), { recursive: true }); },
    extra: { ".gitignore": "build\n.gradle\n", "settings.gradle": 'rootProject.name = "shop"\n', "build.gradle": 'plugins { id "java" }\nrepositories { mavenLocal(); mavenCentral() }\ndependencies {\n  testImplementation "junit:junit:4.13.2"\n}\n' },
  },
  {
    name: "Minitest", tool: () => findProgram(root, "ruby"), source: "lib/cart.rb", testFile: "test/cart_test.rb",
    bug: "module Cart\n  def self.total(items)\n    items[0].abs\n  end\n\n  def self.label\n    'a'\n  end\nend\n", fix: "module Cart\n  def self.total(items)\n    items.sum\n  end\n\n  def self.label\n    'b'\n  end\nend\n",
    test: "require 'minitest/autorun'\nrequire 'cart'\n\nclass CartTest < Minitest::Test\n  def test_adds = assert_equal(3, Cart.total([1, 2]))\n  def test_empty = assert_equal(0, Cart.total([]))\n  def test_later = skip('later')\nend\n",
    adds: "test_adds", empty: "CartTest.test_empty", skipped: "test_later",
  },
  {
    name: "RSpec", tool: () => findOnPath(root, "rspec"), source: "lib/cart.rb", testFile: "spec/cart_spec.rb",
    bug: "module Cart\n  def self.total(items)\n    items[0].abs\n  end\n\n  def self.label\n    'a'\n  end\nend\n", fix: "module Cart\n  def self.total(items)\n    items.sum\n  end\n\n  def self.label\n    'b'\n  end\nend\n",
    test: "require 'cart'\n\nRSpec.describe Cart do\n  it('adds') { expect(Cart.total([1, 2])).to eq(3) }\n  it('adds nothing for an empty cart') { expect(Cart.total([])).to eq(0) }\n  xit('later') {}\nend\n",
    adds: "Cart adds", empty: "Cart adds nothing for an empty cart", skipped: "Cart later",
  },
  {
    name: "PHPUnit", tool: () => findProgram(root, "php") && findOnPath(root, "composer"), source: "src/Cart.php", testFile: "tests/CartTest.php",
    prepare: [["composer", "require", "--dev", "--no-interaction", "--quiet", "phpunit/phpunit"]],
    bug: "<?php\nnamespace Shop;\n\nfinal class Cart\n{\n    public static function total(array $items): int\n    {\n        return $items[0]->price;\n    }\n\n    public static function label(): string\n    {\n        return 'a';\n    }\n}\n",
    fix: "<?php\nnamespace Shop;\n\nfinal class Cart\n{\n    public static function total(array $items): int\n    {\n        return array_sum(array_column($items, 'price'));\n    }\n\n    public static function label(): string\n    {\n        return 'b';\n    }\n}\n",
    test: "<?php\nuse PHPUnit\\Framework\\TestCase;\nuse Shop\\Cart;\n\nfinal class CartTest extends TestCase\n{\n    private function item(int $price): object { return (object) ['price' => $price]; }\n    public function testAdds(): void { $this->assertSame(3, Cart::total([$this->item(1), $this->item(2)])); }\n    public function testEmpty(): void { $this->assertSame(0, Cart::total([])); }\n    public function testLater(): void { $this->markTestSkipped('later'); }\n}\n",
    extra: { ".gitignore": "vendor\n", "composer.json": '{"autoload": {"psr-4": {"Shop\\\\": "src/"}}}\n', "phpunit.xml": '<phpunit bootstrap="vendor/autoload.php"></phpunit>\n' }, adds: "testAdds", empty: "CartTest.testEmpty", skipped: "testLater",
  },
  {
    name: ".NET", tool: () => (process.env.CI ? findProgram(root, "dotnet") : null), source: "src/Cart.cs", testFile: "CartTests.cs", prepare: [["dotnet", "restore"]],
    bug: 'namespace Shop;\n\npublic static class Cart\n{\n    public static int Total(int[] items)\n    {\n        return items[0];\n    }\n\n    public static string Label()\n    {\n        return "a";\n    }\n}\n',
    fix: 'namespace Shop;\n\npublic static class Cart\n{\n    public static int Total(int[] items)\n    {\n        return System.Linq.Enumerable.Sum(items);\n    }\n\n    public static string Label()\n    {\n        return "b";\n    }\n}\n',
    test: 'using Shop;\nusing Xunit;\n\nnamespace Shop.Tests;\n\npublic class CartTests\n{\n    [Fact] public void Adds() => Assert.Equal(3, Cart.Total(new[] { 1, 2 }));\n    [Fact] public void Empty() => Assert.Equal(0, Cart.Total(new int[0]));\n    [Fact(Skip = "later")] public void Later() { }\n}\n',
    extra: { ".gitignore": "bin\nobj\n", "Shop.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><RollForward>LatestMajor</RollForward></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" /><PackageReference Include="xunit" Version="2.9.2" /><PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" /></ItemGroup></Project>\n' },
    adds: "Adds", empty: "CartTests.Empty", skipped: "Later",
  },
];

for (const language of LANGUAGES) {
  const missing = !language.tool() || (process.env.CI !== undefined && offline && language.prepare !== undefined);
  // CI names the tools that must be there, so that a missing one cannot pass as a skipped test.
  if (missing && process.env.REQUIRE_LANGUAGES) throw new Error(language.name + " is not installed.");
  test(language.name + ": assertion, crash, skip and untested change are told apart", { skip: missing && "not installed" }, async (t) => {
    const files = Object.fromEntries(Object.entries({ ...language.extra, [language.source]: language.bug }).map(([path, text]) => [path, text.replace("JUPITER", "5.12.2").replace("SUREFIRE", "3.5.5")]));
    const dir = project(t, files);
    language.setup?.(dir);
    const { begin, ledger, proveAll } = tools(dir);
    begin();
    ledger.save(finding({ files: [language.source] }));
    put(dir, { [language.testFile]: language.test });
    if (!offline) for (const [command, ...args] of language.prepare ?? []) try { execFileSync(command!, args, { cwd: dir, stdio: "pipe" }); } catch (error: any) { if (!existsSync(join(dir, "build")) && !existsSync(join(dir, "target"))) throw new Error(String(error.stdout) + error.stderr); }
    put(dir, { [language.source]: language.fix });
    const names = [language.adds, language.empty, language.skipped, ...(language.more ?? [])];
    const { results, parts } = await proveAll(language.testFile, names.map((test_name) => ({ finding_id: "total-is-wrong", test_name })), 240_000);
    assert.deepEqual(results.map((r) => [r.test_name, r.result]), names.map((name) => [name, name === language.empty ? "weak" : name === language.skipped ? "inconclusive" : "proven"]), JSON.stringify(results, null, 1));
    const line = language.fix.split("\n").findIndex((text) => /["']b["']/.test(text)) + 1;
    assert.deepEqual(parts, { tried: 2, total: 2, untested: [language.source + ":" + line] });
  });
}

/** A workspace: the tool and its settings sit at the top, the code in a package. */
async function workspace(t: Parameters<typeof project>[0], files: Record<string, string>, test: string, testFile: string) {
  const dir = project(t, { ".gitignore": "node_modules\n", "packages/a/src/cart.ts": "export const total = (items: number[]) => items[0];\n", ...files });
  linkModules(dir);
  const { begin, ledger, prove } = tools(dir);
  begin();
  ledger.save(finding({ files: ["packages/a/src/cart.ts"] }));
  put(dir, { "packages/a/src/cart.ts": "export const total = (items: number[]) => items.reduce((a, b) => a + b, 0);\n", [testFile]: test });
  const [result] = await prove(testFile, "adds");
  assert.equal(result!.result, "proven", result!.detail);
}

test("Jest and Vitest use the settings at the top of a workspace", async (t) => {
  const body = 'import { total } from "@a/cart";\ntest("adds", () => expect(total([1, 2])).toBe(3));\n';
  const own = { "package.json": "{}", "packages/a/package.json": '{"name":"a"}' };
  await workspace(t, { ...own, "vitest.config.mjs": 'export default { resolve: { alias: { "@a": new URL("./packages/a/src", import.meta.url).pathname.replace(/^\\/(\\w:)/, "$1") } } };\n' }, 'import { expect, test } from "vitest";\n' + body, "packages/a/cart.test.ts");
  await workspace(t, {
    ...own, "jest.config.json": JSON.stringify({ moduleNameMapper: { "^@a/(.*)$": "<rootDir>/packages/a/src/$1" }, transform: { "\\.ts$": "<rootDir>/strip.cjs" } }),
    "strip.cjs": 'module.exports = { process: (code) => ({ code: code.replace(/: number\\[\\]/g, "").replace(/import (\\{.*\\}) from (.*);/g, "const $1 = require($2);").replace(/export const (\\w+)/g, "const $1 = exports.$1") }) };\n',
  }, body, "packages/a/cart.test.ts");
});

test("Jest and Vitest use a package's own folder when its tests run there", async (t) => {
  const own = { "packages/a/package.json": '{"name":"a","scripts":{"test":"x"}}', "packages/a/src/cart.js": "exports.total = (items) => items[0];\n" };
  const body = 'const { total } = require("./cart");\ntest("adds", () => expect(total([1, 2])).toBe(3));\n';
  for (const [settings, head] of [
    [{ "jest.config.js": 'module.exports = { roots: ["<rootDir>/src"] };\n', "src/x.js": "" }, ""],
    [{ "vite.config.mjs": 'export default { test: { include: ["src/**/*.test.js"] } };\n' }, 'import { expect, test } from "vitest";\nimport { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n'],
  ] as const) {
    const dir = project(t, { ".gitignore": "node_modules\n", "package.json": "{}", ...own, ...settings });
    linkModules(dir);
    const { begin, ledger, prove } = tools(dir);
    begin();
    ledger.save(finding({ files: ["packages/a/src/cart.js"] }));
    put(dir, { "packages/a/src/cart.js": "exports.total = (items) => items.reduce((a, b) => a + b, 0);\n", "packages/a/src/cart.test.js": head + body });
    const [result] = await prove("packages/a/src/cart.test.js", "adds");
    assert.equal(result!.result, "proven", result!.detail);
  }
});

test("node:test runs through tsx when the project does", (t) =>
  workspace(t, { "package.json": "{}", "packages/a/package.json": '{"name":"a","type":"module","scripts":{"test":"tsx --test test/*.test.ts"}}' },
    'import assert from "node:assert";\nimport { test } from "node:test";\nimport { total } from "../src/cart.js";\ntest("adds", () => assert.equal(total([1, 2]), 3));\n', "packages/a/test/cart.test.ts"));

test("a report cannot be imitated by what a test prints", () => {
  assert.deepEqual(readJunit('<testsuite><testcase classname="a.B" name="x &gt; y"><failure type="T&amp;U" message="a > b">no</failure><system-out><![CDATA[</testcase><testcase name="fake" classname="a.B"/>]]></system-out></testcase></testsuite>'), [
    { classname: "a.B", name: "x > y", kind: "failure", type: "T&U" },
  ]);
});

test("go: output from before the assertion marker, and a race of names", () => {
  const event = (Action: string, Test: string, Output?: string) => JSON.stringify({ Action, Package: "x", Test, Output });
  const { tests } = readGo([event("output", "TestA", "    a_test.go:6: want 3\n"), event("fail", "TestA"), event("output", "TestAB", "panic: boom\n"), event("fail", "TestAB"), "# x [build failed]"].join("\n"));
  assert.deepEqual(tests.map((t) => [t.name, t.assertion]), [["TestA", true], ["TestAB", false]]);
});

test("rust: unwrap in the test file and an assertion elsewhere are crashes", () => {
  const source = "fn a() {\n    let x = find().unwrap();\n    assert!(x);\n}\n";
  const output = (place: string) => "test a ... FAILED\n\nfailures:\n\n---- a stdout ----\n\nthread 'a' (7) panicked at " + place + ":\nmessage\n\n\nfailures:\n    a\n";
  const verdict = (place: string) => readRust(output(place), "crates/x/tests/t.rs", source)[0]!.assertion;
  assert.deepEqual([verdict("tests/t.rs:2:20"), verdict("tests\\t.rs:3:5"), verdict("src/lib.rs:3:5")], [false, true, false]);
});

test(".net: an exception is not an assertion", () => {
  const row = (id: string, message: string) => '<UnitTestResult testId="' + id + '" testName="n" outcome="Failed"><Output><ErrorInfo><Message>' + message + "</Message></ErrorInfo></Output></UnitTestResult>";
  const xml = "<TestRun><Results>" + row("1", "Assert.Equal() Failure: Values differ") + row("2", "System.IndexOutOfRangeException : Index was outside") + '</Results><TestDefinitions><UnitTest name="n" id="1"><TestMethod className="Shop.CartTests" name="Adds" /></UnitTest></TestDefinitions></TestRun>';
  assert.deepEqual(readTrx(xml).map((t) => [t.name, t.assertion]), [["CartTests.Adds", true], ["n", false]]);
});
