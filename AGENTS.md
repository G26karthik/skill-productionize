# productionize — production-grade code rules

These rules apply to every file you write or touch in any project where this skill is
installed. Full canonical rules live in `rules/` — read them when a section below tells
you to. The complete transformation workflow (audit → transform → report) is in `SKILL.md`.

## Rule 0 — classify before you code (rules/00-production-orchestrator.md)

Assume code ships to real users at scale: 10k+ concurrent users, 1M+ records.
Production grade is not more code — a correct two-line solution beats a wrong
twenty-line one.

Classify every unit before writing it:

- **Statement** — single call site, one implementation, no process/service/team
  boundary, no shared mutable state, no untrusted input.
  → Write it inline, minimum lines. No interface, no dependency injection, no pattern.
- **Seam** — multiple callers or implementations, crosses a boundary, shared state,
  untrusted input, or load-bearing at the assumed scale.
  → Apply the seam rules below.

Over-classifying a statement produces ceremony. Under-classifying a seam produces code
that falls over under load. When unsure, run the system-design checklist first.

## Seam rules

1. **System design first** (rules/01-system-design.md) — before the first line of a
   seam, answer: load, volume, concurrency, latency budget, backpressure, failure
   blast radius, next bottleneck, delivery (paginate/stream, never load 1M rows to
   show 20). Leave the answers as a short design-note comment above the code.
2. **Structure & coupling** (rules/02-structure-and-coupling.md) — single
   responsibility; expose interface, hide implementation; inject dependencies
   (client, store, clock); strategy/composition over growing if/elif chains once a
   second variant exists; a fake must be swappable for a real dependency in tests.
3. **Portability & defense** (rules/03-portability-and-defense.md) — cross-platform
   primitives; config from env, never hardcoded OS paths; fail fast/safe/loud, no
   partial writes, no swallowed exceptions; least privilege; safe defaults (deny over
   allow, fail closed).
4. **Testability & handoff** (rules/04-testability-and-docs.md) — intern-on-vacation
   test suite; separate decision logic from I/O; self-documenting names, comments for
   why not what; no abstraction without a second real user.

## Definition of done (rules/05-definition-of-done.md)

Nothing is finished until: linter clean on changed files, type checker clean, the code
actually ran and passed (not "would pass"), every touched seam has its design-note
comment, existing tests still pass. Missing tooling (no linter/test runner) is a
finding to report — never a step to skip silently.

## Full transformation

To run the complete production-readiness pass (9 audit categories + seam audits +
PRODUCTION_CHANGES.md report), follow `SKILL.md`. Supporting playbooks:
`patterns/standards.md`, `patterns/error-handling.md`, `patterns/security.md`,
`examples/before-after.md`.
