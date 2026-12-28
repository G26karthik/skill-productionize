# Architecture

Productionize is two parts that work alone and better together.

- **The skill** (`skills/productionize`) holds judgement: how to scope, what to ask, what to fix, what to
  leave to people. It is Markdown, so any agent can use it.
- **The MCP server** (`mcp`) holds what must not depend on a model's word: repeatable detection,
  arithmetic, evidence and the count of what is still open.

The dividing line is one question: *would you believe this if the author of the change told you?*
"This endpoint should be private" needs judgement. "This test failed before the fix" needs a machine.

```
 agent (any MCP client)                CI
        | stdio                         | command line
  +-----v-------------------------------v------+
  |  server.ts                main.ts          |  adapters: schemas, approval, text, exit codes
  +--------------------+-----------------------+
  |  scan   ledger   prove   gate   load       |  core: plain functions, no MCP
  +--------------------+-----------------------+
  |  project   git   source   runner           |  the only code that touches files and processes
  +--------------------------------------------+
        |                |                 |
   working tree    .productionize/    temporary copies
```

The core knows nothing about MCP. The command line runs the same functions in CI.

## The tools

| Tool | Answers | Writes | Runs project code |
|---|---|---|---|
| `scan_repo` | Where should I look first, and what kind of project is this? | `.productionize/` | no |
| `record_finding` | What did the agent decide? | `.productionize/` | no |
| `prove_fix` | Does this test fail without the fix and pass with it? | `.productionize/` | **yes, after approval** |
| `check_gate` | What is still open, unproven, stale or unexplained? | nothing | no |
| `estimate_load` | What do the stated numbers add up to? | nothing | no |
| `get_checklist` | How is this done? For clients without skills | nothing | no |

## How a fix is proven

1. The first `scan_repo` saves the starting point: the commit, plus a copy of any file you had
   already changed. Later commits do not move it.
2. `prove_fix` makes two temporary copies of the working tree. In one, the finding's files are put
   back to how they were at the start. Nothing else differs, so a different result can only come
   from the fix.
3. The named test runs twice in each copy. The server's own reporter collects the results, so
   printed text cannot imitate them.

| Without the fix | With the fix | Result |
|---|---|---|
| fails on an assertion | passes | **proven** |
| crashes | passes | weak: a missing import looks the same |
| file does not load, or the test hangs or is skipped | any | inconclusive |
| passes | passes | not proven: the test does not check this defect |
| two runs disagree | | inconclusive |

A proof stores hashes of the test and the fixed files. Any later edit to them makes it stale.

4. Then the fix is taken apart. Each changed piece is put back alone, and the proven tests run once more. A piece that
   no test misses is reported by file and line: nobody has tested it, or it serves no finding. Changed comments and blank
   lines do not count. This stops after 20 pieces or 90 seconds, and says so. It informs the reader and does not block the gate.

A fix that asks whether it is running inside a test (`NODE_ENV === "test"`, `PYTEST_CURRENT_TEST` and the like) is never
more than weak evidence.

## Languages

The idea of a proof needs no language: two copies, one test, a result that can be trusted. Only the last part differs. So there
is one small adapter per test tool, in `adapters.ts`. It uses the tool the project already has, adds nothing to the project,
and has one hard duty: tell a failed assertion from a crash.

| Tool | How it tells them apart |
|---|---|
| pytest, unittest, `node:test`, Minitest | our own reporter sees the exception object |
| JUnit through Maven, PHPUnit | the report has `failure` for assertions and `error` for the rest |
| JUnit through Gradle | every exception is a `failure`, so the exception type decides |
| Jest, Vitest, RSpec | exception class, matcher result or message in the JSON report |
| `go test` | output marked as an error by the test, and no panic |
| `cargo test` | every failure is a panic, so the place of the panic must be an assertion in the test file |
| `dotnet test` | no field for it, so the message must start like an assertion |

When the output leaves a doubt, the answer is "crash", which is weak evidence. The error is then a proof too few, never one too many.

There is no adapter for "any tool that writes a JUnit report". Some tools write every crash as a `failure`, so it would call crashes proof.

## Decisions

**1. Local, over stdio.** The input is your working tree. A hosted server would need your code uploaded,
plus login, storage and a privacy policy, and could not run your tests. *Cost:* no use from a phone or
a web chat.

**2. State lives in the repository.** The server keeps nothing that matters in memory, so it can restart,
and another agent or a colleague can carry on. The 2026-07-28 protocol dropped sessions as well.
Each finding is its own small file: two branches seldom conflict, and a conflict stops the tools
with a message instead of looking like an empty list. Commit the findings; the starting point stays local.

**3. The model cannot set "proven".** There is no such status in `record_finding`. The gate computes it
from the proof and the current files. The gate also never says "ready". It can see missing
evidence. It cannot see a defect that nobody wrote down.

**4. Few tools, each a step of the work.** Every tool definition costs context in every session. Eight
tools cover the whole job, and most accept a batch. Results come in pages.

**5. Scan rules are few and precise.** Fourteen patterns, most of them for nine languages, for defects that common scanners miss, such
as a remote call with no timeout, or stock read in one statement and written in the next. Secrets,
dependencies and workflow security belong to betterleaks, osv-scanner, Opengrep and zizmor, whose results can be imported. Each rule carries
examples that must and must not match, and the tests run them. A result is a place to read, not a verdict.

**6. Arithmetic, not prophecy.** `estimate_load` multiplies. It never says what will break at a billion
users, because that needs limits somebody measured. Inputs that are guesses stay marked in every
figure that rests on them.

**7. One bundled file.** The plugin runs with plain `node`: no install step, no packages fetched at start.
CI rebuilds the file and fails if it differs from the source.

**8. Judge the change, show the rest.** Teams, companies, open source projects and students want different things from a gate. Most of that conflict goes away
when a pull request answers only for what it changes: a student does not drown in old problems, a team is not blocked by them, and a company still gets strict evidence for all that is new.
So there are no modes for different audiences. There is one record, shown as remarks on lines, as a summary that explains, as JSON to keep, or as SARIF. No setting makes evidence look stronger than it is.

**9. Other scanners by format, not by name.** Results come in through SARIF. The server starts no scanner, so a scan gives the same result on every machine and nothing is downloaded.
A built-in syntax tree (ast-grep, tree-sitter) was left out: it adds megabytes per language, and the scan only points at places to read.

**10. Run it, do not only read it.** Until version 4 the server read code and never started the application. The rehearsal does, and no model decides its result. 18 of the 20 checks have a test with an application that has
exactly that fault (not yet: build and requests), because a check that cannot fail is worth nothing. *Cost:* it needs a recipe, and it is limited to HTTP applications that start without Docker.

**11. The server decides what has to be looked at.** An agent that reads a whole project skips parts of it. `audit` keeps the list. Whether this finds more defects is not measured yet.

## Threat model

The server reads repositories you may not trust and is driven by a model that may be misled by them.

| Threat | Defence |
|---|---|
| Path or link that leads out of the project | The root is fixed when the server starts. Every path is resolved and checked. Links are not followed |
| Git config that names programs to run | Only commands that read objects and the index. Hooks and file-system monitor off. No diff, filter or network |
| A planted `git.exe` or `python.exe` | Programs come from absolute PATH entries outside the project. A committed virtual environment is ignored |
| Running tests is running code | Off until the user approves the exact program, or starts the server with `--allow-run`. A minimal environment without your tokens. Ignored files such as `.env` are not copied. A time limit that ends the whole process tree. `--sandbox` puts every run behind a command the user chose, and only the user can set it |
| Text in the code that addresses the model | Results hold rule names, paths and line numbers, not excerpts. When a test file yields no result, the end of its output is shown |
| Secrets in results | A finding names the place, never the value |
| Text in another scanner's report | Only rule names, severities, help links and places are kept. Paths outside the project are refused |
| An agent that wants a green gate | Proofs go stale on any edit. Deleted tests, dropped assertions, new skips, edits that belong to no finding and dismissed serious findings are all reported |
| A forged ledger file | Not detectable locally. `gate --base <ref> --rerun-proofs --allow-run` in CI runs every proof again |

What this does **not** protect against: tests run with your rights and can read your files and use the
network, so approve them only for projects you would run anyway. A lazy but real assertion still
counts as proof. Processes that detach themselves on Windows may outlive a test.

## Known limits

- Proofs work for the tools in the table above. Other runners are recorded as unproven.
- Compiled languages cost more: every copy is built, so a Gradle proof takes a minute or more. Rust copies share the build of their dependencies.
- Packages have to be downloaded already. Go, Rust, Maven and Gradle run offline; `dotnet` may contact its package source.
- In a JavaScript workspace, a package with build output (a `dist` folder that git ignores) is used from its original place, so a fix in it shows as not proven.
- A finding that was merged is not checked again, except that its pattern blocks when the scan sees it return. The test that came with it stays in the project and runs with the others.
- A file that is moved and more than half rewritten in one pull request counts as new.
- Lines in a new or deleted file are not taken apart.
- Git submodules are not copied, so a test that needs one cannot be proven.
- Files over 512 KB or with lines of 4,000 characters are not scanned. A pull request that changes one names it.
- Projects over 20,000 files or 500 MB can be scanned by folder but not proven.
- Codex and Cursor plugins start servers without saying which project is open, so there the server is added by
  hand (see [mcp.md](mcp.md)).
- Rules read text, not a syntax tree. They miss things and are sometimes wrong.

## Changing it

- A new adapter needs a case in `test/languages.test.ts`, which runs the real tool on a project with an assertion, a crash, a skip and an untested change.
- A new rule needs bad and good examples in `rules.ts`. A test repeats the start of each bad example until the file is 500 KB, to find patterns that get slow.
- A new field in a finding must be optional, or raise `schema` and handle the old one.
- `npm test` in `mcp/` builds the bundle and runs everything, including the attacks above.
