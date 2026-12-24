import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Git } from "./git.ts";
import { fileInside, findProgram, UserError } from "./project.ts";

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

const NODE_REPORTER = `
const open = [];
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === "test:start") { open.length = data.nesting; open[data.nesting] = data.name; }
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (data.details?.type === "suite") continue;
    const cause = data.details?.error?.cause;
    yield JSON.stringify({
      name: [...open.slice(0, data.nesting), data.name].join(" > "),
      outcome: data.skip !== undefined || data.todo !== undefined ? "skipped" : type === "test:pass" ? "passed" : "failed",
      assertion: cause?.code === "ERR_ASSERTION" || cause?.name === "AssertionError",
    }) + "\\n";
  }
}
`;

const PYTHON_DRIVER = `
import importlib.util, json, os, sys
root, test, out = sys.argv[1:4]
wanted = json.loads(sys.argv[4])
sys.path[:0] = [root, os.path.dirname(test)]
def chosen(name):
    plain = name.split("[")[0]
    return wanted is None or any(n in (name, plain) or name.endswith("." + n) or plain.endswith("." + n) for n in wanted)
def add(name, outcome, assertion=False):
    # One line per test, written at once, so that a later hang does not lose it.
    with open(out, "a", encoding="utf-8") as f:
        f.write(json.dumps({"name": name, "outcome": outcome, "assertion": bool(assertion)}) + "\\n")
try:
    import pytest
except ImportError:
    pytest = None
if pytest:
    class Collect:
        def pytest_collection_modifyitems(self, items):
            items[:] = [i for i in items if chosen(i.nodeid.split("::", 1)[1].replace("::", "."))]
        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_makereport(self, item, call):
            report = (yield).get_result()
            if report.when != "call" and report.outcome == "passed":
                return
            error = call.excinfo
            add(item.nodeid.split("::", 1)[1].replace("::", "."), report.outcome,
                error is not None and error.errisinstance((AssertionError, pytest.fail.Exception)))
    pytest.main(["-q", "-p", "no:cacheprovider", "--rootdir", root, test], plugins=[Collect()])
else:
    import unittest
    class Collect(unittest.TextTestResult):
        def name(self, test): return test.id().split(".", 1)[1]
        def addSuccess(self, test): super().addSuccess(test); add(self.name(test), "passed")
        def addFailure(self, test, err): super().addFailure(test, err); add(self.name(test), "failed", True)
        def addError(self, test, err): super().addError(test, err); add(self.name(test), "failed")
        def addSkip(self, test, reason): super().addSkip(test, reason); add(self.name(test), "skipped")
        def addExpectedFailure(self, test, err): super().addExpectedFailure(test, err); add(self.name(test), "skipped")
        def addUnexpectedSuccess(self, test): super().addUnexpectedSuccess(test); add(self.name(test), "failed")
        def addSubTest(self, test, sub, err):
            super().addSubTest(test, sub, err)
            if err: add(self.name(test), "failed", issubclass(err[0], test.failureException))
    spec = importlib.util.spec_from_file_location("proof_target", test)
    module = importlib.util.module_from_spec(spec)
    sys.modules["proof_target"] = module
    spec.loader.exec_module(module)
    def flat(suite):
        for item in suite:
            if isinstance(item, unittest.TestSuite): yield from flat(item)
            else: yield item
    found = [t for t in flat(unittest.defaultTestLoader.loadTestsFromModule(module)) if chosen(t.id().split(".", 1)[1])]
    unittest.TextTestRunner(resultclass=Collect).run(unittest.TestSuite(found))
`;

/** Only what a program needs to start. The user's tokens and database settings stay behind. */
function cleanEnv(scratch: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch, TMPDIR: scratch, CI: "1", NODE_ENV: "test", PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of ["PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "LANG", "NUMBER_OF_PROCESSORS"]) if (process.env[name]) env[name] = process.env[name];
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

function execute(exe: string, args: string[], cwd: string, scratch: string, timeoutMs: number, signal?: AbortSignal): Promise<{ timed_out: boolean; tail: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, env: cleanEnv(scratch), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let tail = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-4000);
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
    // "exit", because a background process that holds the pipes open would delay "close" forever.
    child.on("exit", () => {
      finish();
      setTimeout(() => resolve({ timed_out: timedOut, tail }), 50);
    });
  });
}

function readTests(path: string): TestOutcome[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as TestOutcome];
    } catch {
      return []; // the last line of a run that was stopped
    }
  });
}

function pythonFor(root: string, git: Git): string {
  for (const venv of [".venv", "venv"]) {
    const rel = process.platform === "win32" ? `${venv}/Scripts/python.exe` : `${venv}/bin/python`;
    // A virtual environment is made by the user. One that is committed came with the repository.
    if (lstatSync(join(root, rel), { throwIfNoEntry: false }) && !git.isTracked(rel)) return join(root, rel);
  }
  const python = findProgram(root, "python3", "python");
  if (!python) throw new UserError("Python was not found on PATH.");
  return python;
}

export function runnerFor(root: string, git: Git, testFile: string): Runner {
  const { rel, full } = fileInside(root, testFile);
  let count = 0;
  if (rel.endsWith(".py")) {
    const exe = pythonFor(root, git);
    return {
      exe, label: `${exe} (pytest if installed, otherwise unittest)`,
      async run(copy, test, names, scratch, timeoutMs, signal) {
        const driver = join(scratch, "driver.py");
        const out = join(scratch, `result-${count++}.json`);
        writeFileSync(driver, PYTHON_DRIVER);
        const done = await execute(exe, [driver, copy, join(copy, test), out, JSON.stringify(names)], copy, scratch, timeoutMs, signal);
        return { ...done, tests: readTests(out) };
      },
    };
  }
  if (/\.[cm]?[jt]s$/.test(rel) && /["']node:test["']/.test(readFileSync(full, "utf8"))) {
    const exe = /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : findProgram(root, "node");
    if (!exe) throw new UserError("node was not found on PATH.");
    return {
      exe, label: `${exe} (node:test)`,
      async run(copy, test, names, scratch, timeoutMs, signal) {
        const reporter = join(scratch, "reporter.mjs");
        const out = join(scratch, `result-${count++}.json`);
        writeFileSync(reporter, NODE_REPORTER);
        const flags = [`--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${out}`];
        // Node matches against the names of a test and its parents, joined by spaces.
        for (const name of names ?? []) flags.push(`--test-name-pattern=${name.replaceAll(" > ", " ").replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`);
        const done = await execute(exe, [...flags, join(copy, test)], copy, scratch, timeoutMs, signal);
        return { ...done, tests: readTests(out) };
      },
    };
  }
  throw new UserError(
    "prove_fix can run Python tests (pytest or unittest) and JavaScript or TypeScript tests that use node:test. For anything else, run the test yourself and record the finding as fixed_unproven, with the command and result as the reason.",
  );
}
