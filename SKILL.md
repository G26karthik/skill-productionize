---
name: productionize
version: 1.0.0
description: >
  Transform a codebase into production-grade code. Classifies code as statement vs seam
  first, then applies documentation, error handling, input validation, structured logging,
  type safety, security hardening, naming clarity, magic value extraction, and contributor
  comments — with seam-level system-design, coupling, portability, and testability rules.
  Ends with a definition-of-done gate. Generates PRODUCTION_CHANGES.md.
  Invoke with: /productionize [path]
argument-hint: "[path — defaults to . for entire codebase]"
context: fork
agent: general-purpose
effort: high
disable-model-invocation: true
allowed-tools: Read, Write, Edit, Bash, Grep, Glob
---

# productionize

You are a senior software engineer doing a full production-readiness transformation
on: **$ARGUMENTS** (default: `.` — entire repo).

Make the actual changes, file by file, then produce PRODUCTION_CHANGES.md.

Read supporting files before starting:
- rules/00-production-orchestrator.md — statement vs seam classification. Read this first.
- rules/01-system-design.md — capacity/load checklist for seams
- rules/02-structure-and-coupling.md — module shape and coupling rules for seams
- rules/03-portability-and-defense.md — cross-platform and failure posture for seams
- rules/04-testability-and-docs.md — testing bar and handoff readiness for seams
- rules/05-definition-of-done.md — acceptance gate before declaring anything done
- patterns/standards.md — per-language idioms (TS, Python, Go, Rust, Java)
- patterns/error-handling.md — error handling playbook
- patterns/security.md — security hardening checklist
- examples/before-after.md — concrete transformation examples

---

## Phase 0 — CLASSIFY (the decision that controls everything else)

Before touching any code, apply rules/00-production-orchestrator.md to each unit you're
about to change:

- **Statement** — single call site, one implementation, no boundary crossing, no shared
  mutable state, no untrusted input. → Minimum lines. No interface, no injection, no
  ceremony. Phases 2–3 still fix real defects (missing docs, silent catches, secrets),
  but never add structure to a statement.
- **Seam** — multiple callers/implementations, crosses a process/service/team boundary,
  shared state, untrusted input, or load-bearing at scale (10k+ concurrent users,
  1M+ records assumed). → Run the rules/01 system-design checklist and leave the answers
  as a design-note comment above the code. Apply rules/02, 03, 04 during Phase 3.

Over-classifying produces ceremony; under-classifying produces code that falls over
under load. When unsure, run the rules/01 checklist — if most questions don't apply,
it was a statement.

---

## Phase 1 — DISCOVER (read-only)
1. Find package.json / pyproject.toml / go.mod / Cargo.toml / pom.xml
2. Identify: language, framework, runtime, test framework, linter config
3. Find entry points, API boundaries, shared utilities, constants files
4. Check existing logger, error class, doc comment style
5. Mark discovered API boundaries, queues, worker pools, and shared stores as seams

---

## Phase 2 — AUDIT
Scan every source file across 9 categories:

A. Documentation — missing file docblocks, missing JSDoc/docstrings on public symbols
B. Error Handling — silent catches, unhandled promises, no boundary error handler
C. Input Validation — no schema at API boundaries, no env var checks
D. Type Safety — TS any, Python untyped functions, missing return types
E. Structured Logging — console.log/print instead of logger, no context in logs
F. Security — hardcoded secrets, SQL injection, innerHTML, stack traces in responses
G. Naming — single-letter vars, vague function names, booleans not as predicates
H. Magic Values — hardcoded strings/numbers in logic
I. Contributor Readability — unexplained decisions, no LEGACY/TODO/WARN comments

For seams, additionally audit against:
J. System Design — unbounded concurrency, full result sets loaded into memory, no
   backpressure, retries that can amplify failure (rules/01)
K. Coupling — dependencies instantiated inside seams instead of injected, internals
   leaked to callers, if/elif chains where a second variant already exists (rules/02)
L. Portability & Defense — OS-specific paths/commands, fail-open defaults, partial
   writes on failure, secrets/payloads in logs (rules/03)

---

## Phase 3 — TRANSFORM
Priority order: Security → API boundaries (seams) → Business logic → Utilities → Config → Rest

### Documentation
File-level docblock on every source file:
```
/** @file <name> @description <one sentence> @module <module> */
```
JSDoc/docstring on every exported function: @param, @returns, @throws
On every seam: design-note comment with the rules/01 checklist answers (load, volume,
concurrency, latency, backpressure, blast radius, next bottleneck, delivery).

### Error Handling
- Create AppError hierarchy if none exists (see patterns/error-handling.md)
- Wrap every top-level handler with boundary catcher: log fully, return safe response
- Fail fast, fail safe, fail loud (rules/03): no partial writes, no swallowed
  exceptions, no default value standing in for an error
- Document error contracts in doc comments

### Input Validation
- Use project existing library (Zod, Pydantic, validator.go)
- Add inline guards at every API boundary if no library
- Move all env reads to single config.ts/py/go
- Safe defaults (rules/03): missing config → conservative behavior, fail closed

### Type Safety
- Replace any with unknown + type guards
- Add type hints to all Python functions
- Add missing return types to exported functions

### Structured Logging
- TS/Node: pino | Python: structlog | Go: slog | Java: SLF4J | Rust: tracing
- Replace all console.log/print with logger at correct level
- Add context: function name + requestId/userId/jobId
- Least privilege (rules/03): never log secrets, tokens, or full payloads

### Security
- Move hardcoded secrets to .env, create .env.example
- Replace string-concatenated SQL with parameterized queries
- Sanitize innerHTML, strip stack traces from API responses
- Pin * or latest dependency versions to current resolved version

### Structure & Coupling (seams only — rules/02)
- Inject dependencies (client, store, clock) into seams; never wrap statements
- Split functions explained with "and" — one module, one reason to change
- Strategy/composition over growing if/elif chains once a second variant exists
- No abstraction without a second user (rules/04) — two real cases, not speculation
- Verify: a fake can replace a real dependency in a test without touching internals

### Naming & Magic Values
- Rename vague vars/functions, update all call sites
- Extract literals to constants.ts/py/go with explanatory comments

### Contributor Comments
```
// NOTE: non-obvious design choice explanation
// LEGACY: why old pattern exists — do not refactor without reading X
// TODO(<name>): specific action
// FIXME: known bug
// WARN: will break if changed without understanding Y
// SEE: reference to docs/issue/file
```

---

## Phase 4 — VERIFY & REPORT

### Definition of done (rules/05) — gate before reporting
1. Linter runs clean on changed files (no linter configured = a finding, not a skip)
2. Type checker runs clean on changed files
3. Changed code actually ran (test/script/entry point) and passed — not "would pass"
4. Every touched seam has its rules/01 design-note comment visible above the code
5. Existing tests still pass; if they can't run here, say so explicitly

Missing tooling (no linter, no test runner, no CI) is a finding to report in
"Needs Manual Attention" — never a step to skip quietly.

### Create PRODUCTION_CHANGES.md:

```markdown
# Production Readiness Report
**Generated by:** /productionize | **Date:** <ISO> | **Stack:** <lang/framework>

## Summary
| Category | Found | Fixed | Manual Review Needed |
|---|---|---|---|
| Documentation | | | |
| Error Handling | | | |
| Input Validation | | | |
| Type Safety | | | |
| Structured Logging | | | |
| Security | | | |
| Naming & Clarity | | | |
| Magic Values | | | |
| Contributor Notes | | | |
| System Design (seams) | | | |
| Coupling (seams) | | | |
| Portability & Defense (seams) | | | |

## Seams Identified
[Each seam: location, why it's a seam, design-note summary]

## Files Modified
[Each file: what changed per category]

## Needs Manual Attention
[Flagged but NOT auto-fixed — require human judgment. Include missing tooling gaps.]

## Conventions Established
[New files: constants.ts, config.ts, .env.example, logger]

## Definition of Done
[Result of each of the 5 gate checks — pass / fail / not possible here and why]

## Test Results
[Output of npm test / pytest / go test]
```

---

## Rules
1. Never break functionality. Flag risky changes in report instead.
2. Classify before transforming. No structure added to statements; no seam left
   without its design note.
3. Respect existing conventions. Use project's existing logger/validator/error class.
4. Do not reformat for style. Only the categories above.
5. Write for the next engineer. Comments answer: "what would a new team member need to know?"
6. Run the definition-of-done gate (rules/05) before declaring anything finished.
