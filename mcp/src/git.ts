import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { devNull } from "node:os";
import { findProgram, UserError } from "./project.ts";

const KEEP_ENV = ["PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "SystemRoot", "TEMP", "TMP", "TMPDIR"];

/**
 * Read-only git. A repository's own config can name programs for git to run, so this uses only
 * commands that read objects and the index, and turns off the hooks that could still fire.
 */
export class Git {
  readonly #root: string;
  readonly #exe: string;

  private constructor(root: string, exe: string) {
    this.#root = root;
    this.#exe = exe;
  }

  static open(root: string): Git | null {
    const exe = findProgram(root, "git");
    if (!exe) return null;
    const git = new Git(root, exe);
    try {
      return git.#run("rev-parse", "--is-inside-work-tree").toString().trim() === "true" ? git : null;
    } catch {
      return null;
    }
  }

  #run(...args: string[]): Buffer {
    const env: Record<string, string> = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    for (const name of KEEP_ENV) if (process.env[name]) env[name] = process.env[name];
    const safe = ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", "protocol.allow=never"];
    return execFileSync(this.#exe, [...safe, ...args], {
      cwd: this.#root, env, maxBuffer: 256 * 1024 * 1024, timeout: 60_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
  }

  /** Full commit ID, or null when the ref does not exist (for example, before the first commit). */
  commit(ref = "HEAD"): string | null {
    if (!/^[\w][\w./~^-]{0,200}$/.test(ref)) throw new UserError(`Not a valid git ref: ${ref}`);
    try {
      return this.#run("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).toString().trim();
    } catch {
      return null;
    }
  }

  /** Where the current commit and another one parted, or null when they share no history. */
  mergeBase(commit: string): string | null {
    try {
      return this.#run("merge-base", commit, "HEAD").toString().trim() || null;
    } catch {
      return null;
    }
  }

  /** Tracked files plus new files that are not ignored. */
  files(): string[] {
    const list = this.#run("ls-files", "-z", "--cached", "--others", "--exclude-standard").toString();
    return [...new Set(list.split("\0").filter(Boolean))].sort();
  }

  /** Whether this file or folder, or anything in it, came with the repository. Ignores case, as Windows and macOS do. */
  isTracked(rel: string): boolean {
    return this.#run("ls-files", "-z", "--cached", "--", `:(icase,literal)${rel}`).length > 0;
  }

  /** Path to blob ID for every regular file in a commit. */
  tree(commit: string): Map<string, string> {
    const tree = new Map<string, string>();
    for (const row of this.#run("ls-tree", "-r", "-z", commit).toString().split("\0")) {
      const match = /^100\d{3} blob ([0-9a-f]+)\t(.+)$/s.exec(row);
      if (match) tree.set(match[2]!, match[1]!);
    }
    return tree;
  }

  /** New path to old path, for files that were moved between a commit and HEAD. */
  renames(from: string): Map<string, string> {
    const parts = this.#run("diff-tree", "-r", "-z", "-M", "--relative", "--name-status", "--diff-filter=R", from, "HEAD").toString().split("\0");
    const moved = new Map<string, string>();
    for (let i = 0; i + 2 < parts.length; i += 3) moved.set(parts[i + 2]!, parts[i + 1]!);
    return moved;
  }

  /** Where the project lies in the repository: "" at the top, or for example "app/". */
  prefix(): string {
    return this.#run("rev-parse", "--show-prefix").toString().trim();
  }

  blob(id: string): Buffer {
    return this.#run("cat-file", "blob", id);
  }
}

/** True when the bytes are what git stored, ignoring a Windows checkout's line endings. */
export function sameAsBlob(bytes: Buffer, id: string): boolean {
  const algorithm = id.length === 64 ? "sha256" : "sha1";
  const hash = (data: Buffer) => createHash(algorithm).update(`blob ${data.length}\0`).update(data).digest("hex");
  return hash(bytes) === id || (bytes.includes("\r\n") && hash(Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === id);
}
