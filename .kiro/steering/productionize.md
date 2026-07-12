---
inclusion: always
---

# productionize — production-grade code rules (Kiro steering)

Classify every unit before writing it: **statement** (single call site, no boundary,
no shared state, no untrusted input → minimum lines, zero ceremony) or **seam**
(multiple callers, crosses a boundary, shared state, untrusted input, or load-bearing
at 10k+ concurrent users / 1M+ records → full rigor below). The canonical rules are
inlined live from `rules/`:

#[[file:rules/00-production-orchestrator.md]]

#[[file:rules/01-system-design.md]]

#[[file:rules/02-structure-and-coupling.md]]

#[[file:rules/03-portability-and-defense.md]]

#[[file:rules/04-testability-and-docs.md]]

#[[file:rules/05-definition-of-done.md]]

For the complete production-readiness transformation (audit → transform →
PRODUCTION_CHANGES.md report), follow `SKILL.md` at the repo root.
