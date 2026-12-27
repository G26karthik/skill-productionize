import { spawn, spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { UserError } from "./project.ts";

export interface TestOutcome {
  name: string;
  outcome: "passed" | "failed" | "skipped";
  /** The failure came from an assertion, not from a crash or a missing import. */
  assertion: boolean;
}
export interface TestRun {
  tests: TestOutcome[];
  timed_out: boolean;
  /** End of the output. Shown when a result is unclear, never stored. */
  tail: string;
}
export interface Runner {
  exe: string;
  /** What the user is asked to approve. */
  label: string;
  /** Runs the file, or only the named tests in it. */
  run(copy: string, test: string, names: string[] | null, scratch: string, timeoutMs: number, signal?: AbortSignal): Promise<TestRun>;
}

const TAIL = 4000;
const MAX_OUTPUT = 16 * 1024 * 1024;

/** Only what a program needs to start. The user's tokens and database settings stay behind. */
function cleanEnv(scratch: string, extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch, TMPDIR: scratch, CI: "1", NODE_ENV: "test", NO_COLOR: "1", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of ["PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "LANG", "NUMBER_OF_PROCESSORS"]) if (process.env[name]) env[name] = process.env[name];
  for (const [name, value] of Object.entries(extra)) if (value) env[name] = value;
  return env;
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Runs a program to its end or its time limit. `output` keeps the first 16 MB for runners that report on stdout. */
export function execute(exe: string, args: string[], cwd: string, scratch: string, timeoutMs: number, signal?: AbortSignal, extra: Record<string, string | undefined> = {}): Promise<{ timed_out: boolean; tail: string; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, env: cleanEnv(scratch, extra), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let tail = "";
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-TAIL);
      if ((size += chunk.length) <= MAX_OUTPUT) chunks.push(chunk);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const stop = () => child.pid !== undefined && killTree(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (process.platform !== "win32") stop(); // anything the test left running
    };
    child.on("error", (error) => {
      finish();
      reject(new UserError(`Could not start ${basename(exe)}: ${error.message}`));
    });
    const done = () => resolve({ timed_out: timedOut, tail, output: Buffer.concat(chunks).toString("utf8") });
    child.on("close", done);
    // A background process that holds the pipes open would delay "close" forever.
    child.on("exit", () => {
      finish();
      setTimeout(done, 1000);
    });
  });
}
