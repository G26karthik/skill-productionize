# Evals

Four small projects, scored by running the code the agent leaves behind.

| Project | Language | Written by | Checks |
|---|---|---|---|
| `file-sharing` | Python | an independent agent that never saw the skill | 24 defects, 7 traps |
| `invoices-saas` | Node | an independent agent that never saw the skill | 24 defects, 6 traps |
| `orders-service` | Python | the skill's author | 27 defects, 7 things to keep |
| `csvsum-cli` | Python | the skill's author | a healthy tool with one defect: how much gets added that nobody needed? |

```bash
evals/run.sh none file-sharing claude-sonnet-5-6 1                          # no skill
evals/run.sh skills/productionize file-sharing claude-sonnet-5-6 1          # skill
ARM=with-server MCP=1 evals/run.sh skills/productionize file-sharing claude-sonnet-5-6 1
python evals/check_files.py evals/file-sharing --json                       # untouched: 7 of 31
```

Each run is a real model call on your account. These cost $0.11 to $1.27 at list price.

## Results

Sonnet 5.6 in Claude Code 2.1.358, no user settings or plugins, 2026-12-28. productionize 4.0 is the MCP server alone, without the skill file. Its two runs used a build from just before the last changes.

| | Plain Claude | Claude + productionize |
|---|---|---|
| **invoices-saas** (Node), checks passed of 30 | 27, 27, 28 | 27 |
| **file-sharing** (Python), checks passed of 31 | 31, 31, 31 | 31 |
| Fixes with a test that a machine saw fail without the fix | 0, 0 | **16, 26** |
| Started and tried by a fixed set of checks before "done" | no | **yes, 20 checks** |
| Lines of code added, tests not counted | 380, 665 | **317, 505** |
| Minutes | **3.2, 5.3** | 9.8, 15.7 |
| Dollars | **0.64, 0.87** | 0.94, 1.10 |

Where a cell has two numbers for the last five rows, they are for invoices-saas and file-sharing, from the newest run. Plain Claude writes tests too, but nothing checks that they would fail without the fix.

What a rehearsal finds on the untouched projects, without a model:

| | Faults found | Time |
|---|---|---|
| invoices-saas | 8 failed checks: data of another customer, 5 charges for 1 payment, declined card counted as paid, crash on broken JSON, no limit on a body, hangs with the gateway, default admin token, next migration fails | about 1 minute |
| file-sharing | 5 failed checks: migrations fail the second time, answers 500 to wrong input, shows its code in errors, no limit on a body, prints a secret to the log | about 30 seconds |

## Reading them honestly

- **On these projects productionize does not find more than plain Claude.** They are small, and plain Claude already finds nearly everything, so they cannot show a difference in either direction.
- What it adds here is evidence and less code. It costs more time and money.
- The checks count known defects. A project can have more than the ones on the list.
- On invoices-saas every run fails `api_keys_hashed_at_rest` and `list_is_bounded`. The checker wants the final state, and those changes need more than one release.
- Few runs, only Claude models, only through Claude Code. The author of the tool also wrote the checks of the rehearsal.
- A test set of real projects with defects that their own maintainers fixed later is the next step. Until it exists, there is no claim about real projects.
- Results of earlier versions are in the history of this file.
