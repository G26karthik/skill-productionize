import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { firstTestLine } from "./pieces.ts";
import { execute, type Runner, type TestOutcome, type TestRun } from "./process.ts";
import { findOnPath, findProgram, UserError } from "./project.ts";

/*
 * One adapter per test tool. Each uses the tool the project already has and adds nothing to it.
 * The one thing an adapter must get right is the difference between a failed assertion and a crash,
 * because only the first is proof. Tools say this in different ways, and some do not say it at all.
 * When the output leaves a doubt, the answer is "not an assertion".
 */

const env = (...names: string[]) => Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
const quote = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const anyOf = (names: string[]) => "(" + names.map(quote).join("|") + ")";

/** Folders from the file up to the root. "" is the root itself. */
export function* above(rel: string): Generator<string> {
  for (let dir = posix.dirname(rel); ; dir = posix.dirname(dir)) {
    yield dir === "." ? "" : dir;
    if (dir === ".") return;
  }
}
const holds = (root: string, dir: string, names: string[]) => names.some((name) => existsSync(join(root, dir, name)));
const nearest = (root: string, rel: string, ...names: string[]) => [...above(rel)].find((dir) => holds(root, dir, names));
const highest = (root: string, rel: string, ...names: string[]) => [...above(rel)].findLast((dir) => holds(root, dir, names));

function program(root: string, name: string): string {
  const exe = findProgram(root, name);
  if (!exe) throw new UserError(name + " was not found on PATH.");
  return exe;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined; // the run was stopped, or failed before it wrote a report
  }
}

// ---- JavaScript and TypeScript: Jest and Vitest ----

function jsRunner(root: string, rel: string, text: string): Runner | null {
  const installed = (bin: string) => [...above(rel)].map((dir) => posix.join(dir, "node_modules", bin)).find((path) => existsSync(join(root, path)));
  const jest = installed("jest/bin/jest.js");
  const vitest = installed("vitest/vitest.mjs");
  const useVitest = vitest !== undefined && (jest === undefined || /["']vitest["']/.test(text));
  const bin = useVitest ? vitest : jest;
  if (!bin) return null;
  const exe = /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : program(root, "node");
  // The settings of a workspace often sit at its top, and its tests are then started from there.
  const config = useVitest ? /^vite(?:st)?\.config\.\w+$/ : /^jest\.config\.\w+$/;
  const settings = [...above(rel)].find((dir) =>
    readdirSync(join(root, dir)).some((name) => config.test(name)) || (!useVitest && readJson(join(root, dir, "package.json"))?.jest !== undefined));
  const folder = nearest(root, rel, "package.json") ?? "";
  let count = 0;
  const from = (base: string): Runner => ({
    exe, label: exe + (useVitest ? " (Vitest)" : " (Jest)"),
    async run(copy, test, names, scratch, timeoutMs, signal) {
      const out = join(scratch, "js-" + count++ + ".json");
      const file = posix.relative(base, test);
      const args = useVitest
        ? ["run", file, "--reporter=json", "--outputFile=" + out]
        : ["--runTestsByPath", file, "--json", "--outputFile=" + out, "--ci", "--coverage=false", "--watchman=false", "--cacheDirectory=" + join(scratch, "jest-cache")];
      // Both tools match against the titles of a test and its parents. Jest joins them by spaces, and so did Vitest before version 5.
      if (names) args.push("--testNamePattern=^(" + names.map((name) => name.split(" > ").map(quote).join("( > | )")).join("|") + ")$");
      const done = await execute(exe, [join(copy, bin), ...args], join(copy, base), scratch, timeoutMs, signal);
      const tests: TestOutcome[] = (readJson(out)?.testResults ?? []).flatMap((suite: any) =>
        suite.assertionResults.map((t: any) => ({
          name: [...t.ancestorTitles, t.title].filter(Boolean).join(" > "),
          outcome: t.status === "passed" || t.status === "failed" ? t.status : "skipped",
          assertion:
            (t.failureDetails ?? []).some((d: any) => d?.matcherResult) ||
            (t.failureMessages ?? []).some((m: string) => /^(?:\w*AssertionError\b|Error: expect\(|assert(?:\.\w+)?\(|TestingLibraryElementError\b)/.test(m)),
        })));
      // With a name pattern, both tools list every other test as skipped.
      return { ...done, tests: names ? tests.filter((t) => names.includes(t.name)) : tests };
    },
  });
  return { ...from(folder), others: settings !== undefined && settings !== folder ? [from(settings)] : [] };
}

// ---- Go ----

function goRunner(root: string, rel: string, text: string): Runner {
  const base = nearest(root, rel, "go.mod");
  if (base === undefined) throw new UserError("No go.mod was found above " + rel + ".");
  const exe = program(root, "go");
  const inFile = [...text.matchAll(/^func (Test\w*)\(/gm)].map((m) => m[1]!);
  const home = homedir();
  const cache = process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "go-build")
    : process.platform === "darwin" ? join(home, "Library", "Caches", "go-build") : join(process.env.XDG_CACHE_HOME ?? join(home, ".cache"), "go-build");
  return {
    exe, label: exe + " (go test)",
    async run(copy, test, names, scratch, timeoutMs, signal) {
      const folder = "./" + posix.relative(base, posix.dirname(test));
      const top = [...new Set(names?.map((name) => name.split("/")[0]!) ?? inFile)];
      const done = await execute(exe, ["test", "-json", "-count=1", "-vet=off", "-run", "^" + anyOf(top) + "$", folder], join(copy, base), scratch, timeoutMs, signal, {
        GOPATH: join(home, "go"), GOCACHE: cache, ...env("GOPATH", "GOCACHE", "GOMODCACHE", "GOROOT", "GOFLAGS", "GOEXPERIMENT", "CGO_ENABLED", "CC"), GOPROXY: "off", GOTOOLCHAIN: "local",
      });
      return { ...done, ...readGo(done.output) };
    },
  };
}

export function readGo(output: string): Pick<TestRun, "tests" | "tail"> {
  const found = new Map<string, { outcome?: TestOutcome["outcome"]; reported: boolean; crashed: boolean }>();
  let tail = "";
  for (const line of output.split("\n")) {
    let event: { Action?: string; Test?: string; Output?: string; OutputType?: string };
    try {
      event = JSON.parse(line);
    } catch {
      tail += line + "\n";
      continue;
    }
    if (event.Output) tail = (tail + event.Output).slice(-4000);
    if (!event.Test) continue;
    const test = found.get(event.Test) ?? { reported: false, crashed: false };
    found.set(event.Test, test);
    if (event.Action === "pass") test.outcome = "passed";
    else if (event.Action === "fail") test.outcome = "failed";
    else if (event.Action === "skip") test.outcome = "skipped";
    else if (event.Output) {
      // New Go versions mark what t.Error and t.Fatal print. Before that, it is a line that starts with a test file.
      if (event.OutputType === "error" || /^\s+\S+_test\.go:\d+: /.test(event.Output)) test.reported = true;
      if (/^panic: |^fatal error: /.test(event.Output)) test.crashed = true;
    }
  }
  const tests = [...found].flatMap(([name, test]): TestOutcome[] => {
    if (!test.outcome) return [];
    // A parent fails because of its subtests, and prints nothing itself.
    const family = [...found].filter(([other]) => other === name || other.startsWith(name + "/")).map(([, t]) => t);
    return [{ name, outcome: test.outcome, assertion: test.outcome === "failed" && family.some((t) => t.reported && t.outcome === "failed") && !family.some((t) => t.crashed) }];
  });
  return { tests, tail };
}

// ---- Rust ----

function rustRunner(root: string, rel: string): Runner {
  const base = nearest(root, rel, "Cargo.toml");
  if (base === undefined) throw new UserError("No Cargo.toml was found above " + rel + ".");
  const exe = program(root, "cargo");
  const inside = posix.relative(base, rel);
  const integration = /^tests\/([^/]+?)(?:\.rs|\/main\.rs)$/.exec(inside)?.[1];
  const target = integration ? ["--test", integration] : existsSync(join(root, base, "src/lib.rs")) ? ["--lib"] : ["--bins"];
  // The tests of src/cart/tests.rs are called cart::tests::name.
  const module = integration ? "" : inside.replace(/^src\//, "").replace(/(?:\/mod)?\.rs$/, "").replaceAll("/", "::").replace(/^(?:lib|main)$/, "");
  return {
    exe, label: exe + " (cargo test)",
    async run(copy, test, names, scratch, timeoutMs, signal) {
      const filter = names ? ["--exact", ...names] : module ? [module + "::"] : [];
      const done = await execute(exe, ["test", "--offline", ...target, "--", ...filter], join(copy, base), scratch, timeoutMs, signal, {
        CARGO_HOME: join(homedir(), ".cargo"), RUSTUP_HOME: join(homedir(), ".rustup"), ...env("CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "RUSTFLAGS", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"),
        // Shared by all copies, so that dependencies are compiled once. The files of a new copy are newer than what earlier copies built.
        CARGO_TARGET_DIR: join(scratch, "target"), CARGO_TERM_COLOR: "never", RUST_BACKTRACE: "0",
      });
      return { ...done, tests: readRust(done.output, test, readFileSync(join(copy, test), "utf8")) };
    },
  };
}

/** Rust reports every failure as a panic, with its place. An assertion is a panic whose place in the test file is an assertion. */
export function readRust(output: string, test: string, source: string): TestOutcome[] {
  const lines = source.split(/\r?\n/);
  const first = firstTestLine(source);
  const sections = new Map(output.split(/^(?=---- .+ stdout ----$)/m).slice(1).map((part) => [/^---- (.+) stdout ----/.exec(part)![1]!, part]));
  return [...output.matchAll(/^test (.+?)(?: - should panic)? \.\.\. (ok|FAILED|ignored)/gm)].map(([, name, word]) => {
    const section = sections.get(name!) ?? "";
    const panic = [...section.matchAll(/^thread .* panicked at (.+):(\d+):(\d+):$/gm)].at(-1);
    const here = panic && ("/" + test).endsWith("/" + panic[1]!.replaceAll("\\", "/").replace(/^\.\//, ""));
    const code = here && Number(panic[2]) >= first ? (lines[Number(panic[2]) - 1] ?? "").slice(Number(panic[3]) - 1) : "";
    return {
      name: name!, outcome: word === "ok" ? "passed" : word === "ignored" ? "skipped" : "failed",
      assertion: word === "FAILED" && (/^(?:\w+::)*(?:debug_)?(?:assert\w*|panic|unreachable)!/.test(code) || /^note: test did not panic as expected/m.test(section)),
    };
  });
}

// ---- Reports in the JUnit XML format ----

interface Case { classname: string; name: string; kind: "passed" | "failure" | "error" | "skipped"; type: string }

const unescape = (text: string) => text.replace(/&(?:lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-f]+));/gi, (all, dec, hex) =>
  dec || hex ? String.fromCodePoint(parseInt(dec ?? hex, dec ? 10 : 16)) : ({ "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" } as Record<string, string>)[all] ?? "&");
const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:.-]+)="([^"]*)"/g)].map((m) => [m[1]!, unescape(m[2]!)]));

export function readJunit(xml: string): Case[] {
  // What a test printed sits in CDATA, and must not be taken for a result.
  const clean = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  return [...clean.matchAll(/<testcase\b((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, head, body = ""]) => {
    const { name = "", classname = "" } = attributes(head!);
    const bad = /<(failure|error|skipped)\b((?:\s+[\w:.-]+="[^"]*")*)/.exec(body);
    return { classname, name, kind: (bad?.[1] ?? "passed") as Case["kind"], type: bad ? attributes(bad[2]!).type ?? "" : "" };
  });
}

/** Results of one class in a folder of reports. Several rows of a parameterised test share a name. */
function classResults(folder: string, className: string, isAssertion: (c: Case) => boolean): TestOutcome[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith(".xml")).flatMap((name) => readJunit(readFileSync(join(folder, name), "utf8")))
    .filter((c) => c.classname === className || c.classname.startsWith(className + "$"))
    .map((c) => ({
      name: c.classname.split(".").at(-1)! + "." + (c.name.replace(/[([{].*$/s, "").trim() || c.name),
      outcome: c.kind === "passed" || c.kind === "skipped" ? c.kind : "failed", assertion: isAssertion(c),
    }));
}

// ---- Java and Kotlin: Maven and Gradle ----

function javaProgram(root: string): string {
  const name = process.platform === "win32" ? "java.exe" : "java";
  const home = process.env.JAVA_HOME && join(process.env.JAVA_HOME, "bin", name);
  return home && existsSync(home) ? home : program(root, "java");
}

function jvmRunner(root: string, rel: string, text: string): Runner {
  const base = nearest(root, rel, "pom.xml", "build.gradle", "build.gradle.kts");
  if (base === undefined) throw new UserError("No pom.xml or build.gradle was found above " + rel + ".");
  const pack = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
  const className = (pack ? pack + "." : "") + posix.basename(rel).replace(/\.\w+$/, "");
  const inClass = (name: string) => (pack ? pack + "." : "") + name;
  const java = javaProgram(root);
  return holds(root, base, ["pom.xml"]) ? maven(root, rel, base, java, className, inClass) : gradle(root, rel, base, java, className, inClass);
}

function maven(root: string, rel: string, base: string, java: string, className: string, inClass: (name: string) => string): Runner {
  const found = findOnPath(root, process.platform === "win32" ? "mvn.cmd" : "mvn");
  const script = found && realpathSync.native(found);
  // The script only starts Java. Starting it directly needs no shell, so nothing in a test name can reach one.
  const home = script && [dirname(dirname(script)), join(dirname(dirname(script)), "libexec")].find((dir) => existsSync(join(dir, "boot")));
  const jar = home && readdirSync(join(home, "boot")).find((name) => /^plexus-classworlds-.*\.jar$/.test(name));
  if (!home || !jar) throw new UserError("Maven was not found on PATH.");
  const top = highest(root, rel, "pom.xml") ?? base;
  return {
    exe: java, label: java + " (Maven at " + home + ")",
    async run(copy, _test, names, scratch, timeoutMs, signal) {
      const reports = join(copy, base, "target", "surefire-reports");
      rmSync(reports, { recursive: true, force: true });
      const wanted = names?.map((name) => inClass(name.slice(0, name.lastIndexOf("."))) + "#" + name.slice(name.lastIndexOf(".") + 1)) ?? [className];
      const module = base === top ? [] : ["-pl", posix.relative(top, base), "-am"];
      const done = await execute(java, [
        "-classpath", join(home, "boot", jar), "-Dclassworlds.conf=" + join(home, "bin", "m2.conf"), "-Dmaven.home=" + home, "-Dmaven.mainClass=org.apache.maven.cling.MavenCling",
        "-Dmaven.multiModuleProjectDirectory=" + join(copy, top), "org.codehaus.plexus.classworlds.launcher.Launcher",
        "-o", "-B", "test", "-Dtest=" + wanted.join(","), "-DfailIfNoTests=false", "-Dsurefire.failIfNoSpecifiedTests=false", ...module,
      ], join(copy, top), scratch, timeoutMs, signal, env("JAVA_HOME"));
      // Surefire writes <failure> only for assertion errors, and <error> for the rest.
      return { ...done, tests: classResults(reports, className, (c) => c.kind === "failure") };
    },
  };
}

function gradle(root: string, rel: string, base: string, java: string, className: string, inClass: (name: string) => string): Runner {
  const top = highest(root, rel, "settings.gradle", "settings.gradle.kts") ?? base;
  const wrapper = posix.join(top, "gradle/wrapper/gradle-wrapper.jar");
  const own = existsSync(join(root, wrapper));
  const exe = own ? java : process.platform === "win32" ? null : findOnPath(root, "gradle");
  if (!exe) throw new UserError("This project has no Gradle wrapper, and prove_fix could not start Gradle another way.");
  const home = process.env.GRADLE_USER_HOME ?? join(homedir(), ".gradle");
  if (own) {
    const url = /^distributionUrl=.*\/(.+)\.zip/m.exec(readFileSync(join(root, top, "gradle/wrapper/gradle-wrapper.properties"), "utf8"))?.[1];
    if (url && !existsSync(join(home, "wrapper", "dists", url))) throw new UserError("Gradle is not downloaded yet. Run the project's gradlew once, then try again.");
  }
  const task = base === top ? "test" : ":" + posix.relative(top, base).replaceAll("/", ":") + ":test";
  return {
    exe, label: exe + " (Gradle)",
    async run(copy, _test, names, scratch, timeoutMs, signal) {
      const reports = join(copy, base, "build", "test-results", "test");
      rmSync(reports, { recursive: true, force: true }); // without its reports, Gradle runs the tests again
      const wanted = (names?.map(inClass) ?? [className]).flatMap((name) => ["--tests", name]);
      const start = own ? ["-classpath", join(copy, wrapper), "org.gradle.wrapper.GradleWrapperMain"] : [];
      const done = await execute(exe, [...start, task, ...wanted, "--offline", "--no-daemon", "--no-build-cache", "--console=plain"], join(copy, top), scratch, timeoutMs, signal, {
        ...env("JAVA_HOME", "ANDROID_HOME"), GRADLE_USER_HOME: home,
      });
      // Gradle writes <failure> for every exception, so the type has to tell.
      return { ...done, tests: classResults(reports, className, (c) => c.kind === "failure" && /Assertion\w*(?:Error|Exception)$|ComparisonFailure$|MultipleFailuresError$|ConditionNotSatisfiedError$/.test(c.type)) };
    },
  };
}

// ---- C#, F# and Visual Basic ----

function dotnetRunner(root: string, rel: string, text: string): Runner {
  const base = [...above(rel)].find((dir) => readdirSync(join(root, dir)).some((name) => /\.(?:cs|fs|vb)proj$/.test(name)));
  if (base === undefined) throw new UserError("No project file was found above " + rel + ".");
  const project = readdirSync(join(root, base)).find((name) => /\.(?:cs|fs|vb)proj$/.test(name))!;
  const exe = program(root, "dotnet");
  const classes = [...text.matchAll(/\bclass\s+(\w+)/gi)].map((m) => m[1]!);
  let count = 0;
  return {
    exe, label: exe + " (dotnet test)",
    async run(copy, _test, names, scratch, timeoutMs, signal) {
      const report = "net-" + count++ + ".trx";
      const filter = (names ?? classes.map((name) => name + ".")).map((name) => "FullyQualifiedName~" + name.replace(/[\\()&|=!~]/g, "\\$&")).join("|");
      const done = await execute(exe, ["test", project, "--nologo", "--filter", filter, "--logger", "trx;LogFileName=" + report, "--results-directory", scratch, "-p:NuGetAudit=false"], join(copy, base), scratch, timeoutMs, signal, {
        NUGET_PACKAGES: join(homedir(), ".nuget", "packages"), ...env("NUGET_PACKAGES", "DOTNET_ROOT", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"),
        DOTNET_CLI_HOME: scratch, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", MSBUILDDISABLENODEREUSE: "1", DOTNET_CLI_UI_LANGUAGE: "en",
      });
      const path = join(scratch, report);
      return { ...done, tests: existsSync(path) ? readTrx(readFileSync(path, "utf8")) : [] };
    },
  };
}

export function readTrx(xml: string): TestOutcome[] {
  const names = new Map([...xml.matchAll(/<UnitTest\b([^>]*)>([\s\S]*?)<\/UnitTest>/g)].map(([, head, body]) => {
    const method = attributes(/<TestMethod\b([^>]*)/.exec(body!)?.[1] ?? "");
    return [attributes(head!).id!, (method.className ?? "").split(",")[0]!.split(".").at(-1) + "." + (method.name ?? "").replace(/\(.*$/s, "")];
  }));
  return [...xml.matchAll(/<UnitTestResult\b((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/g)].map(([, head, body = ""]) => {
    const { testId = "", testName = "", outcome } = attributes(head!);
    const message = unescape(/<ErrorInfo>\s*<Message>([\s\S]*?)<\/Message>/.exec(body)?.[1] ?? "");
    return {
      name: names.get(testId) ?? testName, outcome: outcome === "Passed" ? "passed" : outcome === "Failed" ? "failed" : "skipped",
      // The report has no field for this. Exceptions start with their type, assertions with one of these.
      assertion: outcome === "Failed" && /^\s*(?:Assert\.|Expected\b|Multiple failures)/.test(message),
    };
  });
}

// ---- PHP ----

function phpRunner(root: string, rel: string): Runner {
  const base = [...above(rel)].find((dir) => existsSync(join(root, dir, "vendor/bin/phpunit")));
  if (base === undefined) throw new UserError("vendor/bin/phpunit was not found. Run composer install first.");
  const exe = program(root, "php");
  let count = 0;
  return {
    exe, label: exe + " (PHPUnit)",
    async run(copy, test, names, scratch, timeoutMs, signal) {
      const out = join(scratch, "php-" + count++ + ".xml");
      const filter = names ? ["--filter", "/::" + anyOf(names.map((name) => name.split(".").at(-1)!)) + "( with data set .*)?$/"] : [];
      const done = await execute(exe, [join("vendor", "bin", "phpunit"), "--do-not-cache-result", "--log-junit", out, ...filter, posix.relative(base, test)], join(copy, base), scratch, timeoutMs, signal, env("PHPRC", "PHP_INI_SCAN_DIR"));
      const tests = existsSync(out) ? readJunit(readFileSync(out, "utf8")) : [];
      return {
        ...done,
        tests: tests.map((c) => ({
          name: c.classname.split(".").at(-1) + "." + c.name.replace(/ with data set .*$/s, ""),
          outcome: c.kind === "passed" || c.kind === "skipped" ? c.kind : "failed", assertion: c.kind === "failure",
        })),
      };
    },
  };
}

// ---- Ruby ----

const MINITEST_DRIVER = `
require "json"
out, test, names = ARGV
ARGV.clear
$wanted = JSON.parse(names)
$out = out
require "minitest"
class ProofReporter < Minitest::AbstractReporter
  def record(result)
    errors = result.failures
    row = { name: "#{result.klass}.#{result.name}", outcome: result.skipped? ? "skipped" : result.passed? ? "passed" : "failed",
            assertion: errors.any? && errors.none? { |e| e.is_a?(Minitest::UnexpectedError) } }
    File.open($out, "a") { |f| f.puts(JSON.generate(row)) }
  end
end
def Minitest.plugin_proof_init(_options) = reporter << ProofReporter.new
Minitest.extensions << "proof"
require "minitest/autorun"
Minitest::Test.singleton_class.prepend(Module.new do
  def runnable_methods = super.select { |name| $wanted.nil? || $wanted.include?("#{self}.#{name}") }
end)
load test
`;

function rubyRunner(root: string, rel: string, text: string): Runner {
  const exe = program(root, "ruby");
  const spec = rel.endsWith("_spec.rb");
  if (!spec && /Test::Unit|test\/unit/.test(text)) throw new UserError("prove_fix runs Minitest and RSpec, not test-unit. Record the finding as fixed_unproven.");
  const base = nearest(root, rel, "Gemfile") ?? "";
  const bundled = existsSync(join(root, base, "Gemfile"));
  const settings = join(root, base, ".bundle");
  const gems = join(root, base, "vendor", "bundle");
  let count = 0;
  return {
    exe, label: exe + (spec ? " (RSpec)" : " (Minitest)"),
    async run(copy, test, names, scratch, timeoutMs, signal) {
      const out = join(scratch, "rb-" + count++ + ".json");
      const file = posix.relative(base, test);
      const bundle = bundled ? ["-S", "bundle", "exec"] : [];
      let args: string[];
      if (spec) args = [...(bundled ? bundle : ["-S"]), "rspec", "--format", "json", "--out", out, file, ...(names ?? []).flatMap((name) => ["-e", name])];
      else {
        const driver = join(scratch, "minitest_driver.rb");
        writeFileSync(driver, MINITEST_DRIVER);
        args = [...(bundled ? [...bundle, "ruby"] : []), "-Ilib", "-Itest", driver, out, join(copy, test), JSON.stringify(names)];
      }
      const done = await execute(exe, args, join(copy, base), scratch, timeoutMs, signal, {
        // Version managers and user gems are found through the home folder.
        HOME: homedir(), USERPROFILE: process.platform === "win32" ? homedir() : undefined, RAILS_ENV: "test", RACK_ENV: "test", BUNDLE_FROZEN: bundled ? "true" : undefined,
        ...env("GEM_HOME", "GEM_PATH", "BUNDLE_PATH", "BUNDLE_WITHOUT", "RBENV_ROOT"),
        ...(existsSync(settings) && { BUNDLE_APP_CONFIG: settings }), ...(existsSync(gems) && { BUNDLE_PATH: gems }),
      });
      return { ...done, tests: spec ? readRspec(out, names) : readLines(out) };
    },
  };
}

const readLines = (path: string): TestOutcome[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

function readRspec(path: string, names: string[] | null): TestOutcome[] {
  return (readJson(path)?.examples ?? [])
    .map((e: any) => ({
      name: e.full_description, outcome: e.status === "passed" || e.status === "failed" ? e.status : "skipped",
      assertion: /^RSpec::(?:Expectations|Mocks)::|^Minitest::Assertion$/.test(e.exception?.class ?? ""),
    }))
    // -e also matches longer names that start the same way.
    .filter((t: TestOutcome) => !names || names.includes(t.name));
}

/** The runner for a test file, or null when no tool here can run it. */
export function adapterFor(root: string, rel: string, text: string): Runner | null {
  if (/\.[cm]?[jt]sx?$/.test(rel)) return jsRunner(root, rel, text);
  if (rel.endsWith("_test.go")) return goRunner(root, rel, text);
  if (rel.endsWith(".rs")) return rustRunner(root, rel);
  if (/\.(?:java|kt|scala|groovy)$/.test(rel)) return jvmRunner(root, rel, text);
  if (/\.(?:cs|fs|vb)$/.test(rel)) return dotnetRunner(root, rel, text);
  if (rel.endsWith(".php")) return phpRunner(root, rel);
  if (rel.endsWith(".rb")) return rubyRunner(root, rel, text);
  return null;
}
