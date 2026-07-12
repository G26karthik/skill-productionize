# productionize — production-grade code rules (Antigravity)

Activation: Always On.

Assume code ships to real users at scale: 10k+ concurrent users, 1M+ records.
Production grade is not more code — a correct two-line solution beats a wrong
twenty-line one.

## Classify before you code

- **Statement** — single call site, one implementation, no boundary crossing, no shared
  mutable state, no untrusted input. → Write it inline, minimum lines. No interface, no
  dependency injection, no pattern.
- **Seam** — multiple callers/implementations, crosses a process/service/team boundary,
  shared state, untrusted input, or load-bearing at the assumed scale. → Apply the seam
  rules below.

When unsure, run the system-design checklist in `rules/01-system-design.md` — if most
questions don't apply, it was a statement.

## Seam rules (read the linked file before applying)

1. `rules/01-system-design.md` — answer load, volume, concurrency, latency budget,
   backpressure, failure blast radius, next bottleneck, and delivery (paginate/stream)
   before the first line of code; leave answers as a design-note comment above the code.
2. `rules/02-structure-and-coupling.md` — single responsibility, encapsulation, inject
   dependencies, composition over if/elif chains, fakes swappable in tests.
3. `rules/03-portability-and-defense.md` — cross-platform primitives, config from env,
   fail fast/safe/loud, least privilege, safe (fail-closed) defaults.
4. `rules/04-testability-and-docs.md` — intern-on-vacation test suite, decision logic
   separated from I/O, self-documenting names, no abstraction without a second user.

## Definition of done — `rules/05-definition-of-done.md`

Linter clean, type checker clean, code actually ran and passed, design notes visible on
every touched seam, existing tests pass. Missing tooling is a finding to report, never
a step to skip silently.

## Full transformation workflow

For the complete production-readiness pass (audit → transform → PRODUCTION_CHANGES.md
report), follow `SKILL.md` at the repo root.
