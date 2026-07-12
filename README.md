# productionize — Claude Code Skill

Transform any codebase into production-grade, industry-standard code with one command.

## Usage
```
/productionize          # entire codebase
/productionize src/     # specific folder
/productionize src/api/users.ts  # single file
```

## What it does
5-phase transformation. Phase 0 classifies every unit as **statement** (single call
site, no boundary — gets minimum lines, zero ceremony) or **seam** (crosses a boundary,
shared state, untrusted input, load-bearing at 10k+ users / 1M+ records — gets full rigor).

Then 9 base categories on everything:
documentation · error handling · input validation · type safety · structured logging ·
security hardening · naming clarity · magic value extraction · contributor comments

Plus seam-only rules (see `rules/`):
system-design checklist (load, volume, concurrency, backpressure, blast radius) ·
structure & coupling · portability & fail-safe defense · testability & handoff

Ends with a definition-of-done gate: linter clean, types clean, code actually ran,
design notes visible, tests pass — missing tooling reported, never skipped silently.

Generates PRODUCTION_CHANGES.md — full report of what changed and why.

## Install
```bash
# Personal (all your projects)
mkdir -p ~/.claude/skills/
cp -r productionize/ ~/.claude/skills/

# Project-level (commit to repo)
mkdir -p .claude/skills/
cp -r productionize/ .claude/skills/
```

## Supported languages
TypeScript · Python · Go · Rust · Java · Kotlin

## License
MIT
