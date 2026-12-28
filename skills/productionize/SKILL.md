---
name: productionize
description: Makes existing code safe to run for real users, from a small CLI to a service at very large scale. Finds defects that cause outages, data loss, breaches or silent errors, fixes the ones that are safe to fix, proves each fix by running it, and reports what still needs a human. Use when asked to productionize, harden or launch-check a codebase, or for a production readiness review. Not for new features or restyling.
license: MIT
metadata:
  version: "4.0.0"
---

# productionize

The target is the files, folder or project named in the request. If none is named, it is the whole repository.

Production means that strangers depend on this code while nobody is watching it. It is ready when a
named owner can notice failure, limit it, recover from it and change the code safely, with proof in
proportion to the harm it could do. Make the target meet that bar. You are done when every finding is either fixed and
shown to work, or listed for a human with the reason. A file with no findings is a finished
file: leave it untouched. If the user asked only for an audit or review, do steps 1, 2 and 5 and
edit nothing.

**If the productionize MCP tools are available, let them do what they do better than you.** `scan_repo` before you
change anything: it saves the starting point. `audit` gives you the code part by part with questions, until nothing is
left out; look for defects that no question names too. For anything that runs as a server, `rehearse_deploy` before you fix: it starts the application and shows
what breaks. `record_finding` for the list of findings. `prove_fix` once per test file with all its claims, after your last edit; it also names changed lines that no test needs.
Then `rehearse_deploy` again, and `check_gate` before you report, with its evidence table in the report. If the project has other scanners, import their SARIF results with the
server's command line: `node <plugin folder>/mcp/dist/productionize.mjs import <file>`. If the user wants nothing changed, call `scan_repo` with `record` off.
If a tool is missing or refuses, do the step yourself and say so.

## 1. Scope

Read the docs, manifests, CI, deploy config, schema and tests. Then settle four things.

**What is in.** Skip scratch, example, vendored and generated code, and anything marked as a
prototype. If the whole target is out of scope, say so and stop.

**The tier.** Pick it from evidence in the repo and name the evidence. If unsure, take the lower
tier and list what the next one would need.

| Tier | What it is | What it owes |
|---|---|---|
| T0 | Script, prototype | No secrets in code, clear errors, a line on how to run it |
| T1 | Library, CLI | T0, plus checked input, correct exit codes or error types, tests, a lockfile if it has dependencies |
| T2 | Networked service, scheduled job | T1, plus everything in steps 2 and 3 |
| T3 | Money, login, personal data, or something others depend on | T2, plus proof by test for retries, duplicates and access rules |

A T3 path inside a smaller project is judged as T3 on its own. Do not add T2 machinery (health
checks, metrics, containers, config modules) to T0 or T1 code.

**The real scale.** Take it from docs, schema or config. Never invent traffic or row counts. If
it is unknown, say so, and flag only code whose cost grows without a limit.

**The contracts.** List what others rely on: public signatures, response fields, exit codes,
stdout format, names of environment variables, table columns, log and metric names. These stay as they are.

Run the existing tests, linter and type checker now, so that you can tell your failures from old ones.

## 2. Audit

Write the list of findings before you edit anything. Each one has an ID, the file and line, the input
or event that triggers it, the bad outcome, and the fix. **If you cannot name the trigger and the
outcome, it is not a finding.** Missing docblocks, short names, inline literals and `print` in a
CLI are not findings by themselves.

First split the code:

- **Statement**: one caller, one implementation, no boundary, no shared state, no untrusted
  input. Fix real defects inline and add no structure.
- **Seam**: crosses a process, network, team or trust boundary, touches shared state, or has a
  side effect that cannot be undone.

Ask these nine questions of every seam. They are where defects hide after the obvious ones are gone.

1. **Input.** What arrives that the code did not expect: missing, wrong type, negative, huge, or
   a value outside the allowed set? A valid signature or login does not make the values valid.
2. **Failure.** What does the caller see when a dependency errors, hangs or returns nonsense?
   Does anything report success after a failure?
3. **Unknown outcome.** If a charge, send or create times out, it may have happened. What record
   is left to settle it later?
4. **Twice.** What happens when the same request, job or webhook runs again, or arrives late?
5. **At once.** Two callers read, both decide, both write. What stops them? Remember that a
   lock in one process does not cover other instances.
6. **Growth.** Which query, list, queue, cache, loop or retry has no limit? Check every endpoint
   that returns a list, not only the main one.
7. **Access and exposure.** May this caller touch this particular object? What leaks through
   logs, error replies or source?
8. **Rollout.** Old and new versions run side by side during a deploy, and you may roll back.
   Does each migration, config key and message format survive that?
9. **One-way doors.** Which choice here is cheap to change today and very expensive once data and
   clients depend on it: IDs, tenant key, API shape, time, money, deletion?

Rank findings by how many people one failure hurts and how hard it is to undo, not by how easy
they are to fix.

Then read only the reference that matches what you found:

| The code has | Read |
|---|---|
| Remote calls, retries, queues, shared state, bulk writes, caches | `references/reliability.md` |
| Untrusted input, login, secrets, files, dependencies, CI workflows | `references/security.md` |
| Something that gets deployed: migrations, probes, telemetry, containers | `references/operations.md` |
| Stated growth or large numbers, or tables shared by many customers | `references/scale.md` |
| Several customers' or people's personal data, company buyers, several teams | `references/enterprise.md` |
| An LLM SDK, a model that picks tools in a loop, or an MCP server | `references/llm-agents.md` |
| Code in any language that you are about to edit | the first section of `references/languages.md`, and the one for that language |

## 3. Fix

Work through data loss and security, then wrong results, then operability.

- Every changed line serves a finding. Make the smallest change that fixes it, and look for an
  existing helper in the repo before you write one.
- Use the logger, validator and error types the project has. If it has none, use the standard
  library or framework. Add a dependency only when a finding needs it, and check first that the
  package is real and maintained.
- Add an interface, wrapper or config module only when two real callers need it today.
- The contract is what the docs promise. Behaviour that the docs forbid, or that exists only because
  of the defect, is not a contract: fix it, and mention it under "Before you deploy".
- If the full fix would break a contract, needs several releases or a major upgrade, do the part that
  is safe today and list only the rest. Add the new column and write both, start storing the safe
  form for new records, add the new field beside the old one. A finding goes to a human because it
  needs a decision, not because it is work.
- Comment only what the next editor would otherwise break. Never invent history, ticket numbers
  or load figures. Leave existing warning comments in place.
- Stay in the working tree. Do not deploy, migrate or delete real data, rotate secrets, use any
  key or login you find, or rewrite the commit history. Do not stash, reset or discard the user's
  uncommitted work.
- Take a committed secret out of the code and tell the human to rotate it. Name the file and the
  setting. Never repeat the value in a report, test, comment or log.

Rerun the tests after each group of related fixes.

## 4. Prove

- For each fixed defect, write the test first and watch it fail, then fix it. The test sends the
  triggering input or event and asserts on the behaviour, including the error path. To try a test
  against the old code, copy the old version to a temporary folder. At T0 and T1, one test per
  real defect is enough.
- Take a larger fix apart: put one part back at a time and run its tests. A part that no test misses is
  untested. Test it if it matters, and remove it if it serves no finding.
- Rehearse the deploy you describe. Take the old schema with data in it, run your migration twice,
  start the new code, and check that the old code still works with the new schema.
- Run the full tests, linter and type checker again and compare with the first run.
- Read your own diff once, looking for bugs. Undo any change that serves no finding. Note
  anything a deploy now needs: a new variable, a new table, an order of steps.
- If you skipped, loosened or deleted a test, or silenced a linter, say so in the report.
- If something could not be run, write "not run" and why. Never write that it would pass.

## 5. Report

With three findings or fewer, put the report in your reply. Otherwise write
`PRODUCTION_CHANGES.md`, one line per item, and keep the reply to the verdict and the human items.

Give it these parts, in this order, and leave out the empty ones:

- **Production readiness**, with the name of the target. Below it, one line: the tier and the evidence for it, and the
  verdict. The verdict is ready, ready after the human items, or not ready.
- **Before you deploy.** New settings, migrations and their order, secrets to rotate, how to roll back.
- **Fixed.** A table: ID, where, what could happen, the fix, and the proof (the test or command).
- **Needs a human.** The decision, why it was not made here, and a recommendation.
- **Not checked.** What was out of scope, could not be run, or cannot be seen from the code.
- **Checks run.** Each command, its exit code, and the result before and after.
