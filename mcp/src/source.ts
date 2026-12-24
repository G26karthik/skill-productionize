/** Just enough parsing for the rules: comments and strings blanked out, offsets unchanged. */

export type Language = "py" | "js" | "go" | "jvm" | "sql" | "yaml" | "other";

export function languageOf(path: string): Language {
  const ext = /\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (ext === "py") return "py";
  if (["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"].includes(ext)) return "js";
  if (ext === "go") return "go";
  if (["java", "kt", "kts", "scala"].includes(ext)) return "jvm";
  if (ext === "sql") return "sql";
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
  let code = "";
  let bare = "";
  let i = 0;
  const put = (end: number, inCode: boolean, inBare: boolean) => {
    const part = text.slice(i, end);
    code += inCode ? part : blank(part);
    bare += inBare ? part : blank(part);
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
  const cLike = language === "js" || language === "go" || language === "jvm";

  while (i < text.length) {
    const char = text[i]!;
    const lineEnd = () => (text.indexOf("\n", i) === -1 ? text.length : text.indexOf("\n", i));
    if (cLike && text.startsWith("//", i)) put(lineEnd(), false, false);
    else if ((cLike || language === "sql") && text.startsWith("/*", i)) put(until("*/", i + 2), false, false);
    else if (language === "sql" && text.startsWith("--", i)) put(lineEnd(), false, false);
    else if ((language === "py" || language === "yaml") && char === "#" && (language === "py" || i === 0 || /\s/.test(text[i - 1]!))) put(lineEnd(), false, false);
    else if (language === "py" && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const docstring = /(^|[:\n])\s*$/.test(code.slice(-200)) || code.trim() === "";
      put(closeQuote(text.slice(i, i + 3), i + 3, true), !docstring, false);
    } else if (language !== "yaml" && language !== "other" && (char === '"' || char === "'" || (char === "`" && cLike))) {
      const holdsCode = (char === "`" && language === "js") || (language === "py" && /[fF][rR]?$/.test(code.slice(-2)));
      put(closeQuote(char, i + 1, char === "`"), true, holdsCode);
    } else if (language === "js" && char === "/" && /(^|[(,=:[!&|?{};\n]|return)\s*$/.test(bare.slice(-40))) {
      // A regular expression literal, whose quotes must not open a string.
      const end = /^\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\n\\[])+\//.exec(text.slice(i, i + 1000));
      put(i + (end ? end[0].length : 1), true, end === null);
    } else put(i + 1, true, true);
  }
  return { code, bare };
}

/** The text between an opening bracket and its partner, or null when it does not close nearby. */
export function between(bare: string, open: number): string | null {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let at = open; at < Math.min(bare.length, open + 6000); at++) {
    const char = bare[at]!;
    if (pairs[char]) stack.push(pairs[char]);
    else if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return bare.slice(open + 1, at);
    }
  }
  return null;
}

export const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;
