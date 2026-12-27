import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRules, languageOf, RULES } from "../src/rules.ts";
import { mask } from "../src/source.ts";

const hits = (id: string, path: string, text: string) =>
  applyRules({ path, language: languageOf(path), text, ...mask(text, languageOf(path)) }).filter((m) => m.rule.id === id);

for (const rule of RULES) {
  test(`${rule.id} matches its bad examples and not its good ones`, () => {
    for (const { path, text } of rule.bad) assert.ok(hits(rule.id, path, text).length > 0, `should match ${path}: ${text}`);
    for (const { path, text } of rule.good) assert.deepEqual(hits(rule.id, path, text), [], `should not match ${path}: ${text}`);
  });
}

test("masking keeps every offset and line break", () => {
  for (const [path, text] of [
    ["a.py", '"""doc # not"""\nx = "a # b"  # real\ny = f"{z}"\n'],
    ["a.js", "const r = /[\"'/]/g; // c\nconst s = `a ${b} // no`; /* m\n */ const u = 'http://x';"],
    ["a.sql", "SELECT 'it''s' -- c\n FROM t"],
    ["a.rs", "fn f<'a>(x: &'a str) { let q = '\"'; let n = '\\n'; let r = r#\"a \" // no\"#; } // c\n"],
    ["a.rb", "x = \"#{a} # b\" # c\ny = 'z'\n"],
    ["a.php", "<?php\n#[Attr]\n$x = \"a $b // no\"; # c\n"],
    ["a.cs", "var x = $\"{a} // no\"; // c\n"],
  ] as const) {
    const { code, bare } = mask(text, languageOf(path));
    assert.equal(code.length, text.length);
    assert.equal(bare.length, text.length);
    assert.equal(code.split("\n").length, text.split("\n").length);
  }
  const js = mask("const r = /[\"'/]/g; const u = 'http://x'; // gone", "js");
  assert.match(js.code, /'http:\/\/x'/);
  assert.doesNotMatch(js.code, /gone/);
  assert.doesNotMatch(mask('x = 1\n\ndef f():\n    """requests.get(url)"""\n', "py").code, /requests/);
});

test("the line number points at the code, not at the blank line before it", () => {
  assert.equal(hits("swallowed-error", "a.py", "try:\n    f()\n\nexcept Exception:\n    pass\n")[0]?.line, 4);
});
