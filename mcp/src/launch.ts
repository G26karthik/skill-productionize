import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Git } from "./git.ts";
import { cleanEnv, killTree } from "./process.ts";
import { findOnPath, findProgram, isInside, UserError } from "./project.ts";
import { pythonFor } from "./runner.ts";

/** A program that keeps running, such as a server. */
export interface Running {
  output(): string;
  /** Null while it runs. */
  exit(): { code: number | null } | null;
  /** Resolves when it has ended, or after the time. */
  ended(ms: number): Promise<boolean>;
  signal(name: NodeJS.Signals): void;
  kill(): Promise<void>;
}

const MANAGERS = ["npm", "npx", "pnpm", "yarn", "corepack"];
const plain = /^[\w@.,/:=+\\-]*$/;

/** The program and arguments to start. A program comes from PATH or the user's own virtual environment, never from the repository. */
function resolve(root: string, git: Git, command: string[]): { exe: string; args: string[]; verbatim?: boolean } {
  const [name, ...args] = command as [string, ...string[]];
  if (/^node(\.exe)?$/.test(name)) return { exe: findProgram(root, "node") ?? process.execPath, args };
  if (/^python3?(\.exe)?$/.test(name)) return { exe: pythonFor(root, git, "main.py"), args };
  const exe = isAbsolute(name) && !isInside(root, name) ? name : findProgram(root, name) ?? findOnPath(root, ...(process.platform === "win32" ? [name + ".cmd", name + ".bat"] : [name]));
  if (!exe) throw new UserError(name + " was not found on PATH. Start the application with a program such as node, python or go, and not with a file of the project.");
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(exe)) return { exe, args };
  // Windows starts these only through its shell, so nothing with a meaning to the shell may pass.
  if (!args.every((arg) => plain.test(arg))) throw new UserError(`${name} cannot be started with these arguments on Windows. Call the program behind it, for example node with its script.`);
  return { exe: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `""${exe}" ${args.join(" ")}"`], verbatim: true };
}

/** The copy links to the user's installed packages. An install in it would delete them. */
export function refuseInstall(command: string[], scripts: Record<string, string>): void {
  const installs = (text: string) => /\b(?:npm|pnpm|yarn|bun)\s+(?:--?\S+\s+)*(?:ci|i|install|add|update|up|upgrade|dedupe|prune|rebuild|uninstall|remove|rm)\b|\byarn\s*(?:$|&&|;)/.test(text);
  const line = command.join(" ");
  const name = command[0]?.replace(/\.(cmd|exe)$/, "") ?? "";
  const called = MANAGERS.includes(name) ? Object.entries(scripts).filter(([script]) => command.includes(script) || command.includes(script.replace(/^(?:pre|post)/, ""))).map(([, text]) => text) : [];
  if (name === "corepack" || [line, ...called].some(installs)) throw new UserError(`"${line}" installs packages. The rehearsal uses the packages that are installed already, so install them first and leave this out.`);
}

const passed = (...names: string[]) => Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));

export function launch(root: string, git: Git, command: string[], cwd: string, scratch: string, env: Record<string, string>): Running {
  const { exe, args, verbatim } = resolve(root, git, command);
  const home = homedir();
  const child = spawn(exe, args, {
    cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32", ...(verbatim && { windowsVerbatimArguments: true }),
    env: {
      ...cleanEnv(scratch, { GOPATH: join(home, "go"), CARGO_HOME: join(home, ".cargo"), RUSTUP_HOME: join(home, ".rustup"), GOPROXY: "off", GOTOOLCHAIN: "local", ...passed("GOPATH", "GOMODCACHE", "GOCACHE", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "LOCALAPPDATA") }),
      NODE_ENV: "production", ...env,
    },
  });
  let output = "";
  let exit: { code: number | null } | null = null;
  const keep = (chunk: Buffer) => (output = (output + chunk.toString("utf8")).slice(-200_000));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const over = new Promise<void>((done) => {
    child.on("error", (error) => {
      output += error.message;
      exit ??= { code: -1 };
      done();
    });
    child.on("exit", (code) => {
      exit ??= { code };
      setTimeout(done, 50); // the last output
    });
  });
  const ended = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([over, new Promise((done) => (timer = setTimeout(done, ms)))]);
    clearTimeout(timer);
    return exit !== null;
  };
  return {
    output: () => output, exit: () => exit, ended,
    signal: (name) => void (exit === null && child.kill(name)),
    async kill() {
      if (child.pid !== undefined) killTree(child.pid);
      await ended(5000);
    },
  };
}
