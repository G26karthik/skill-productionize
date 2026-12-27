/** Just enough parsing for the rules: comments and strings blanked out, offsets unchanged. */

export type Language = "py" | "js" | "go" | "jvm" | "rs" | "cs" | "rb" | "php" | "sql" | "yaml" | "other";

export function languageOf(path: string): Language {
  const ext = /\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (ext === "py") return "py";
  if (["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"].includes(ext)) return "js";
  if (ext === "go") return "go";
  if (["java", "kt", "kts", "scala", "groovy"].includes(ext)) return "jvm";
  if (["rs", "cs", "rb", "php", "sql"].includes(ext)) return ext as Language;
  if (["yml", "yaml"].includes(ext)) return "yaml";
  return "other";
}

const blank = (text: string) => text.replace(/[^\n]/g, " ");

export interface Masked {
  /** Comments and docstrings blanked. Strings kept. */
  code: string;
  /** Plain strings blanked as well. Template literals and f-strings stay, because they hold code. */
  bare: string;
}

export function mask(text: string, language: Language): Masked {
  const code: string[] = [];
  const bare: string[] = [];
  // Only the last bit is ever looked at. Looking at the whole text each time would make long files slow.
  let codeEnd = "";
  let bareEnd = "";
  let started = false;
  let i = 0;
  const put = (end: number, inCode: boolean, inBare: boolean) => {
    const part = text.slice(i, end);
    code.push(inCode ? part : blank(part));
    bare.push(inBare ? part : blank(part));
    codeEnd = (codeEnd + code.at(-1)!.slice(-200)).slice(-200);
    bareEnd = (bareEnd + bare.at(-1)!.slice(-40)).slice(-40);
    started ||= inCode && /\S/.test(part);
    i = end;
  };
  const until = (needle: string, from: number) => {
    const at = text.indexOf(needle, from);
    return at === -1 ? text.length : at + needle.length;
  };
  const closeQuote = (quote: string, from: number, multiline: boolean) => {
    for (let at = from; at < text.length; at++) {
      if (text[at] === "\\" && language !== "sql") at++;
      else if (text.startsWith(quote, at)) return at + quote.length;
      else if (text[at] === "\n" && !multiline) return at;
    }
    return text.length;
  };
  const cLike = ["js", "go", "jvm", "rs", "cs", "php"].includes(language);
  const hash = language === "py" || language === "rb" || language === "php" || language === "yaml";

  // Everything between two of these characters is plain code, so whole stretches can be copied at once.
  const special = /["'`#/-]|r(?=#*")/g;
  while (i < text.length) {
    special.lastIndex = i;
    const next = special.exec(text)?.index ?? text.length;
    if (next > i) {
      put(next, true, true);
      continue;
    }
    const char = text[i]!;
    const lineEnd = () => (text.indexOf("\n", i) === -1 ? text.length : text.indexOf("\n", i));
    if (cLike && text.startsWith("//", i)) put(lineEnd(), false, false);
    else if ((cLike || language === "sql") && text.startsWith("/*", i)) put(until("*/", i + 2), false, false);
    else if (language === "sql" && text.startsWith("--", i)) put(lineEnd(), false, false);
    else if (hash && char === "#" && !(language === "php" && text[i + 1] === "[") && (language !== "yaml" || i === 0 || /\s/.test(text[i - 1]!))) put(lineEnd(), false, false);
    else if (language === "py" && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const docstring = /(^|[:\n])\s*$/.test(codeEnd) || !started;
      put(closeQuote(text.slice(i, i + 3), i + 3, true), !docstring, false);
    } else if (language === "rs" && /^r#*"/.test(text.slice(i, i + 12)) && !/\w/.test(text[i - 1] ?? "")) {
      const marks = /^r(#*)/.exec(text.slice(i, i + 12))![1]!;
      put(until('"' + marks, i + marks.length + 2), true, false);
    } else if (language === "rs" && char === "'" && !/^'(?:\\[^\n]{1,9}?|[^\\\n])'/.test(text.slice(i, i + 13))) {
      put(i + 1, true, true); // a lifetime, not a character
    } else if (language !== "yaml" && language !== "other" && (char === '"' || char === "'" || (char === "`" && cLike))) {
      const end = closeQuote(char, i + 1, char === "`" || language === "rs" || language === "php" || language === "rb");
      const holdsCode =
        (char === "`" && language === "js") || (language === "py" && /[fF][rR]?$/.test(codeEnd.slice(-2))) || (language === "cs" && /\$@?$/.test(codeEnd.slice(-2))) ||
        (char === '"' && ((language === "rb" && text.slice(i, end).includes("#{")) || (language === "php" && text.slice(i, end).includes("$"))));
      put(end, true, holdsCode);
    } else if (language === "js" && char === "/" && /(^|[(,=:[!&|?{};\n]|return)\s*$/.test(bareEnd)) {
      // A regular expression literal, whose quotes must not open a string.
      const end = /^\/(?:\\.|\[(?:\\.|[^\]\n\\])*\]|[^/\n\\[])+\//.exec(text.slice(i, i + 1000));
      put(i + (end ? end[0].length : 1), true, end === null);
    } else put(i + 1, true, true);
  }
  return { code: code.join(""), bare: bare.join("") };
}

export const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** The text between an opening bracket and its partner, or null when it does not close nearby. */
export function between(bare: string, open: number): string | null {
  // Character codes, because this runs for every call in a file and a call that never closes costs the most.
  const expected: number[] = [];
  const end = Math.min(bare.length, open + 6000);
  for (let at = open; at < end; at++) {
    const code = bare.charCodeAt(at);
    if (code === 40) expected.push(41); // ( and )
    else if (code === 91 || code === 123) expected.push(code + 2); // [ ] and { }
    else if (code === expected[expected.length - 1]) {
      expected.pop();
      if (expected.length === 0) return bare.slice(open + 1, at);
    }
  }
  return null;
}
