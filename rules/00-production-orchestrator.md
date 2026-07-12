# Production-grade by default

Default mindset for every file you write or touch, in any language: assume this ships to real users at scale — **10k+ concurrent users, 1M+ records** — unless told otherwise. Production grade is not more code. A correct two-line solution beats a wrong twenty-line one every time.

## The one decision that controls everything else

Before applying any rule below, classify what you're writing.

**Statement** — single call site now and for the foreseeable life of the project, one implementation, no external dependency, doesn't cross a process/service/team boundary, doesn't touch shared mutable state, doesn't handle untrusted input.
→ Write it inline. Minimum lines. No interface, no dependency injection, no pattern, no prompt-and-check ceremony. A capital/lowercase check is a statement. Write the one line.

**Seam** — more than one caller or likely implementation, crosses a boundary (process, service, library, team), touches shared state, handles untrusted input, or sits on a path the system-design checklist (rules/01-system-design.md) flags as load-bearing at the assumed scale.
→ Everything in 02, 03, and 04 applies. Design it like it has to survive contact with another engineer and a million rows.

Getting this classification wrong in either direction is the failure mode. Over-classifying a statement as a seam produces the five-line ceremony around a letter check. Under-classifying a seam as a statement produces the code that falls over at 2,000 concurrent jobs. When unsure, run the system-design checklist first, then decide. If most of its questions don't apply, it was a statement.

## Minimalism first

Apply the smallest correct solution first, always:

1. Does the standard library already do this? Use it.
2. Does one plain function solve it? Write the function.
3. Only when there are two real callers or two real implementations does structure (interface, injection, strategy) earn its place.

If what you're building turns out to be a seam, layer the relevant rules file on top. If it's a statement, the minimalism ladder's answer is final — the other files don't apply.

## Routing

- Capacity, load, concurrency, "will this survive 10x" → rules/01-system-design.md
- Module shape, coupling, extension points → rules/02-structure-and-coupling.md
- Cross-platform behavior, config, failure posture → rules/03-portability-and-defense.md
- Tests, docs, handoff readiness → rules/04-testability-and-docs.md
- Acceptance gate before declaring done → rules/05-definition-of-done.md
