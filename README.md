# productionize

[![ci](https://github.com/G26karthik/skill-productionize/actions/workflows/ci.yml/badge.svg)](https://github.com/G26karthik/skill-productionize/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Makes existing code safe to run for real users. An agent skill finds and fixes the defects that cause outages, data loss,
breaches and silent errors. An MCP server then **proves each fix by machine**: it runs the test on two copies of your project,
with and without the fix, and accepts it only if the test fails in one and passes in the other. It then takes the fix apart and names
changed lines that no test needs. It also **starts your application and tries to break it**: wrong input, a second user, a payment sent five times at once,
a service that hangs, a restart, the next migration, the way back to the old version. Works for JavaScript, TypeScript, Python, Go, Rust, Java, Kotlin, C#, PHP and Ruby ([test tools](docs/mcp.md#languages)).

In a pull request it judges only what the change touches, so it can be switched on in an old project ([GitHub action](docs/mcp.md#in-ci)).

It also knows when to stop. Every edit has to serve a finding with a named trigger and a bad outcome, so a healthy file stays
untouched and a small CLI does not get a service's machinery.

## Install

**Claude Code**, skill and server together:

```
/plugin install productionize --marketplace G26karthik/skill-productionize
```

**Codex**, skill:

```bash
codex plugin marketplace add G26karthik/skill-productionize
codex plugin add productionize@productionize
```

**Cursor, Copilot, Gemini CLI, Antigravity, Kiro CLI, OpenCode, OpenClaw and others**, skill:

```bash
gh skill install G26karthik/skill-productionize productionize --agent <name> --scope user
```

To add the server in Codex, Cursor, Claude Desktop or any other MCP client, see [docs/mcp.md](docs/mcp.md). It runs on your machine,
needs Node 22.18 or newer, and needs no account.

## Use

```
/productionize                     whole repo
/productionize src/api             one folder
"audit this for production, change nothing"
```

Commit your work first, so that you can review the result as one diff. Your agent's normal permission prompts apply.

## How it works

1. **Scope.** Picks a tier from evidence in the repo, from T0 (script) to T3 (money, login, personal data). Each tier owes a different
   amount. Real load comes from the project and is never invented.
2. **Audit.** Asks nine questions of every place where code crosses a boundary: input, failure, unknown outcome, twice, at once,
   growth, access, rollout, and choices that are hard to change later.
3. **Fix.** The smallest change per finding. If a full fix needs several releases, it does the part that is safe today.
4. **Prove.** A test that sends the triggering input and fails without the fix.
5. **Report.** What to do before you deploy, what was fixed and how it was proven, what needs a human, and what was not checked.

| MCP tool | What it does |
|---|---|
| `scan_repo` | Saves the starting point and lists places to read, from 14 precise rules |
| `record_finding` | Saves each decision as a small file in the repo, so that any session can carry on |
| `audit` | Hands out the code part by part, with the questions that fit it, until every part has an answer |
| `rehearse_deploy` | Starts the application from a clean copy and tries to break it, 20 checks, after you allow it |
| `prove_fix` | Runs a test with and without the fix, twice each, after you allow it |
| `check_gate` | Lists what is open, unproven, stale or unexplained, and any weakened tests |
| `estimate_load` | Does the arithmetic from users to requests, connections and storage, and marks every guess |
| `get_checklist` | Gives the method to clients without skills |

The agent cannot mark its own work as proven, and the gate never says "ready". The design, its trade-offs and the threat model are in
[docs/architecture.md](docs/architecture.md). What "production" means here, up to very large scale, is in [docs/production.md](docs/production.md).

## What it runs and sends

- The server is one Node process on your machine. It makes no network calls and collects no data.
- It reads your project, runs read-only `git` commands, and writes only to `.productionize/` in your project and to temporary copies.
- `prove_fix` runs your project's own tests and `rehearse_deploy` starts your application, from a temporary copy and with test settings, and only after you say yes or start the server with `--allow-run`. They can do whatever your code does, including use the
  network, so approve it only for projects you would run anyway.
- `mcp/dist/productionize.mjs` is built from `mcp/src/` and is not minified. CI fails if the two differ.
- The sample projects in `evals/` have security holes on purpose, to test the skill. Nothing in the plugin runs them. Do not deploy them.

## Does it help?

Measured on 2026-12-24 by attacking the code each run left behind. The project below was written by an independent agent that never saw this skill: a
file-sharing service with 24 planted defects and 7 traps. Averages per run:

| | No skill | v1 | v3 skill | v3 skill + server |
|---|---|---|---|---|
| **Sonnet 5.6** (2 runs each): checks passed, of 31 | 31.0 | 30.0 | 30.5 | 30.5 |
| Lines of code added | 653 | 830 | 482 | **454** |
| Fixes proven by machine | 0 | 0 | 0 | **26** |
| Cost at list price, minutes | $1.07, 7 | $0.78, 5 | $0.96, 7 | $1.23, 13 |
| **Haiku 5.5** (3 runs each): checks passed, of 31 | 30.0 | | 30.0 | 29.0 |
| Lines of code added | 749 | | 413 | **331** |
| Fixes proven by machine | 0 | | 0 | **26** |

What that says:

- **It does not find more defects than a current Claude model does with a one-line prompt.** On a second unseen project it scored slightly lower (25.5 against 27.5 of 30),
  partly because it hands some changes to a human that plain Claude simply makes.
- **You get about a quarter to a half less code to review** for about the same defects fixed.
- **You get evidence.** About 26 fixes per run come with a test that a program saw fail without the fix.
- The server roughly doubles the time.

Few runs, small projects, one agent. All numbers, limits and the harness are in [evals/](evals/README.md).

## Always-on rules

[AGENTS.md](AGENTS.md) is a one-page version for everyday coding. Copy it into your project. Keep it short if you edit it: long always-on files
raise cost without a clear gain ([sources](docs/sources.md)).

## Moving from v1

- The skill moved to `skills/productionize/`. If you copied the whole repo into a skills folder, delete that copy and install again.
- The Cursor, Kiro and Antigravity rule files are gone. Those agents read `AGENTS.md`.
- It no longer approves its own shell commands, adds docblocks to every file, or assumes 10,000 users.

## Contributing

- A new rule needs a trigger, a fix, and a source or a failing eval. Say what it replaces.
- Run `npm test` in `mcp/`, and show eval numbers from before and after a change to the skill.

## License

[MIT](LICENSE) © 2026 G. Karthik Koundinya
