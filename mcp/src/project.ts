import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** A mistake the caller can correct. The message says what is wrong and what to do next. */
export class UserError extends Error {}

export const posix = (path: string) => (sep === "\\" ? path.replaceAll("\\", "/") : path);

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function openRoot(dir: string): string {
  let root: string;
  try {
    root = realpathSync.native(resolve(dir));
  } catch {
    throw new UserError(`Project folder not found: ${dir}. Start the server with --root <project folder>.`);
  }
  if (root === parse(root).root || root === realpathSync.native(homedir())) {
    throw new UserError("The project folder is a home folder or a drive root. Start the server with --root <project folder>.");
  }
  return root;
}

/** Resolves a caller's path to an existing file inside the root, after following links. */
export function fileInside(root: string, path: string): { rel: string; full: string } {
  let full: string;
  const asked = resolve(root, path);
  // On Windows, only looking at \\server\share sends the user's login to that server.
  if (asked.startsWith("\\\\") && parse(asked).root.toLowerCase() !== parse(root).root.toLowerCase()) throw new UserError(`Outside the project: ${path}. Only files in the project can be used.`);
  try {
    full = realpathSync.native(asked);
  } catch {
    throw new UserError(`No such file in the project: ${path}. Use a path relative to the project root.`);
  }
  if (!isInside(root, full)) throw new UserError(`Outside the project: ${path}. Only files in the project can be used.`);
  if (!lstatSync(full).isFile()) throw new UserError(`Not a file: ${path}.`);
  return { rel: posix(relative(root, full)), full };
}

/** Finds a program on PATH. Never one inside the project, which a repository could have planted. */
export const findProgram = (root: string, ...names: string[]) => findOnPath(root, ...names.map((name) => (process.platform === "win32" ? name + ".exe" : name)));

export function findOnPath(root: string, ...names: string[]): string | null {
  for (const name of names) {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!isAbsolute(dir)) continue;
      try {
        const path = join(dir, name);
        const full = realpathSync.native(path);
        const stat = lstatSync(full);
        // Windows ships a zero-byte "python.exe" that opens the Store. Rust's "cargo" is a link that works only under its own name.
        if (stat.isFile() && stat.size > 0 && !isInside(root, full) && !isInside(root, path)) return path;
      } catch {
        // not in this folder
      }
    }
  }
  return null;
}

const NOT_SOURCE = new Set([
  ".git", ".productionize", "node_modules", "vendor", "third_party", "dist", "build", "out", "target", "coverage",
  ".next", ".nuxt", ".venv", "venv", "env", "__pycache__", ".tox", ".mypy_cache", ".gradle", ".idea",
]);
/** Build output at the top of a project. Deeper down, these are ordinary folder names, and git already leaves out what it ignores. */
const ONLY_AT_TOP = new Set(["build", "out", "target", "coverage", "env"]);
export const isSource = (rel: string) => !rel.split("/").some((part, depth) => NOT_SOURCE.has(part) && !(depth > 0 && ONLY_AT_TOP.has(part)));
export const isTest = (rel: string) =>
  /(^|\/)(tests?|__tests__|spec|testdata|fixtures|[\w.]+\.(Unit|Integration)?Tests?)\//.test(rel) || /(^|\/)(test_[^/]*|[^/]*(_test|_spec|\.test|\.spec)|tests)\.\w+$|Tests?\.(java|kt|kts|scala|groovy|cs|php|swift)$/.test(rel);

/** Lists files when there is no git. Links are not followed. */
export function walk(root: string, limit: number): string[] {
  const files: string[] = [];
  const pending = [""];
  while (pending.length > 0 && files.length <= limit) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !NOT_SOURCE.has(entry.name)) pending.push(rel);
      else if (entry.isFile()) files.push(rel);
    }
  }
  return files.sort();
}

/** Very long lines are generated code, and they make regular expressions slow. */
export const looksGenerated = (text: string) => /[^\n]{4000}/.test(text);

export type TextFile = { text: string } | { skipped: string };

export function readSource(root: string, rel: string, maxBytes = 512 * 1024): TextFile {
  let stat;
  const full = join(root, rel);
  try {
    stat = lstatSync(full);
  } catch {
    return { skipped: "missing" };
  }
  if (!stat.isFile()) return { skipped: "not a regular file" };
  if (stat.size > maxBytes) return { skipped: "larger than 512 KB" };
  if (!isInside(root, realpathSync.native(full))) return { skipped: "outside the project" };
  const bytes = readFileSync(full);
  if (bytes.subarray(0, 8192).includes(0)) return { skipped: "binary" };
  const text = bytes.toString("utf8");
  if (looksGenerated(text)) return { skipped: "minified or generated" };
  return { text };
}
