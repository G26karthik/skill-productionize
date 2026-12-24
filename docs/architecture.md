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

**4. Few tools, each a step of the work.** Every tool definition costs context in every session. Six
tools cover the whole job, and most accept a batch. Results come in pages.

**5. Scan rules are few and precise.** Fourteen patterns for defects that common scanners miss, such
as a remote call with no timeout, or stock read in one statement and written in the next. Secrets,
dependencies and workflow security belong to gitleaks, osv-scanner, Semgrep and zizmor. Each rule carries
examples that must and must not match, and the tests run them. A result is a place to read, not a verdict.

**6. Arithmetic, not prophecy.** `estimate_load` multiplies. It never says what will break at a billion
users, because that needs limits somebody measured. Inputs that are guesses stay marked in every
figure that rests on them.

**7. One bundled file.** The plugin runs with plain `node`: no install step, no packages fetched at start.
CI rebuilds the file and fails if it differs from the source.

## Threat model

The server reads repositories you may not trust and is driven by a model that may be misled by them.

| Threat | Defence |
|---|---|
| Path or link that leads out of the project | The root is fixed when the server starts. Every path is resolved and checked. Links are not followed |
| Git config that names programs to run | Only commands that read objects and the index. Hooks and file-system monitor off. No diff, filter or network |
| A planted `git.exe` or `python.exe` | Programs come from absolute PATH entries outside the project. A committed virtual environment is ignored |
| Running tests is running code | Off until the user approves the exact program, or starts the server with `--allow-run`. A minimal environment without your tokens. Ignored files such as `.env` are not copied. A time limit that ends the whole process tree |
| Text in the code that addresses the model | Results hold rule names, paths and line numbers, not excerpts. When a test file yields no result, the end of its output is shown |
| Secrets in results | A finding names the place, never the value |
| An agent that wants a green gate | Proofs go stale on any edit. Deleted tests, dropped assertions, new skips, edits that belong to no finding and dismissed serious findings are all reported |
| A forged ledger file | Not detectable locally. `gate --base <ref> --rerun-proofs --allow-run` in CI runs every proof again |

What this does **not** protect against: tests run with your rights and can read your files and use the
network, so approve them only for projects you would run anyway. A lazy but real assertion still
counts as proof. Processes that detach themselves on Windows may outlive a test.

## Known limits

- Proofs work for pytest, unittest and `node:test`. Other runners are recorded as unproven.
- Projects over 20,000 files or 500 MB can be scanned by folder but not proven.
- Codex and Cursor plugins start servers without saying which project is open, so there the server is added by
  hand (see [mcp.md](mcp.md)).
- Rules read text, not a syntax tree. They miss things and are sometimes wrong.

## Changing it

- A new rule needs bad and good examples in `rules.ts`. If a rule starts to match different code, raise
  `RULES_VERSION`.
- A new field in a finding must be optional, or raise `schema` and handle the old one.
- `npm test` in `mcp/` builds the bundle and runs everything, including the attacks above.
