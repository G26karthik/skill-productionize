import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { above, adapterFor } from "./adapters.ts";
import type { Git } from "./git.ts";
import { execute, type Runner, type TestOutcome } from "./process.ts";
import { fileInside, findProgram, UserError } from "./project.ts";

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
origin = os.path.normcase(sys.argv[5])
base = os.path.normpath(os.path.join(root, sys.argv[6])) # the package that the test belongs to
# An editable install puts folders of the original project on the path. The copy has to come first.
inside = [p[len(origin) + 1:] for p in sys.path if os.path.normcase(p).startswith(origin + os.sep)]
first = [base, os.path.dirname(test), os.path.join(base, "src"), root] + [os.path.join(root, rel) for rel in ["src", *inside]]
sys.path[:0] = [p for p in dict.fromkeys(first) if os.path.isdir(p)]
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
            # An assertion that fails while a fixture is set up says nothing about the test itself.
            add(item.nodeid.split("::", 1)[1].replace("::", "."), report.outcome,
                report.when == "call" and error is not None and error.errisinstance((AssertionError, pytest.fail.Exception)))
    folder, configured = os.path.dirname(test), False
    while len(folder) >= len(root) and not configured:
        for name in ("pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"):
            path = os.path.join(folder, name)
            if os.path.isfile(path):
                with open(path, encoding="utf-8", errors="replace") as f: configured = configured or name.endswith("pytest.ini") or "pytest" in f.read()
        folder = os.path.dirname(folder)
    # With settings, pytest finds the right folder by itself, and paths in them count from there.
    where = ["--rootdir", root] if base == root else ["--confcutdir", root] + ([] if configured else ["--rootdir", base])
    pytest.main(["-q", "-p", "no:cacheprovider", *where, test], plugins=[Collect()])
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
    if not found and any(name.startswith("test_") and callable(value) for name, value in vars(module).items()):
        print("This file has tests for pytest, and pytest is not installed for " + sys.executable + ". Install it there, or put the test in a unittest.TestCase.")
    unittest.TextTestRunner(resultclass=Collect).run(unittest.TestSuite(found))
`;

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

/** The package a test belongs to: the nearest folder above it with such a file. Its own test command would start there. */
const packageOf = (root: string, rel: string, marks: (dir: string) => boolean) => [...above(rel)].find((dir) => marks(join(root, dir))) ?? "";

export function pythonFor(root: string, git: Git, test: string): string {
  for (const venv of [...above(test)].flatMap((dir) => [posix.join(dir, ".venv"), posix.join(dir, "venv")])) {
    const python = join(root, venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    // A virtual environment is made by the user. One that is committed came with the repository.
    if (lstatSync(python, { throwIfNoEntry: false }) && !git.isTracked(venv)) return python;
  }
  const python = findProgram(root, "python3", "python");
  if (!python) throw new UserError("Python was not found on PATH.");
  return python;
}

export function runnerFor(root: string, git: Git, testFile: string): Runner {
  const { rel, full } = fileInside(root, testFile);
  let count = 0;
  if (rel.endsWith(".py")) {
    const exe = pythonFor(root, git, rel);
    const base = packageOf(root, rel, (dir) => ["pyproject.toml", "pytest.ini", "setup.py", "setup.cfg", "tox.ini", "requirements.txt"].some((name) => existsSync(join(dir, name))));
    const from = (base: string): Runner => ({
      exe, label: `${exe} (pytest if installed, otherwise unittest)`,
      async run(copy, test, names, scratch, timeoutMs, signal) {
        const driver = join(scratch, "driver.py");
        const out = join(scratch, `result-${count++}.json`);
        writeFileSync(driver, PYTHON_DRIVER);
        const done = await execute(exe, [driver, copy, join(copy, test), out, JSON.stringify(names), root, base], join(copy, base), scratch, timeoutMs, signal);
        return { ...done, tests: readTests(out) };
      },
    });
    return { ...from(""), others: base ? [from(base)] : [] };
  }
  if (/\.[cm]?[jt]s$/.test(rel) && /["']node:test["']/.test(readFileSync(full, "utf8"))) {
    const exe = /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : findProgram(root, "node");
    if (!exe) throw new UserError("node was not found on PATH.");
    const scripts = (dir: string): Record<string, string> | undefined => {
      try {
        const { name, scripts } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        return scripts ?? (name && {}); // a file that only sets the module type is not a package
      } catch {
        return undefined;
      }
    };
    const base = packageOf(root, rel, (dir) => scripts(dir) !== undefined);
    // tsx loads TypeScript that plain Node cannot, such as an import of "./cart.js" that means cart.ts.
    const usesTsx = [base, ""].some((dir) => /\btsx\b/.test(Object.values(scripts(join(root, dir)) ?? {}).join(" "))) && [...above(rel)].some((dir) => existsSync(join(root, dir, "node_modules/tsx")));
    const from = (base: string, tsx: boolean): Runner => ({
      exe, label: `${exe} (node:test)`,
      async run(copy, test, names, scratch, timeoutMs, signal) {
        const reporter = join(scratch, "reporter.mjs");
        const out = join(scratch, `result-${count++}.json`);
        writeFileSync(reporter, NODE_REPORTER);
        const flags = [...(tsx ? ["--import=tsx"] : []), `--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${out}`];
        // Node matches against the names of a test and its parents, joined by spaces.
        for (const name of names ?? []) flags.push(`--test-name-pattern=${name.replaceAll(" > ", " ").replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`);
        const done = await execute(exe, [...flags, join(copy, test)], join(copy, base), scratch, timeoutMs, signal);
        return { ...done, tests: readTests(out) };
      },
    });
    return { ...from("", false), others: [...(usesTsx ? [from(base, true)] : []), ...(base ? [from(base, false)] : []), ...(usesTsx && base ? [from("", true)] : [])] };
  }
  const runner = adapterFor(root, rel, readFileSync(full, "utf8"));
  if (runner) return runner;
  throw new UserError(
    "prove_fix cannot run this test file. It runs pytest, unittest, node:test, Jest, Vitest, go test, cargo test, JUnit through Maven or Gradle, dotnet test, PHPUnit, RSpec and Minitest. For anything else, run the test yourself and record the finding as fixed_unproven, with the command and result as the reason.",
  );
}
