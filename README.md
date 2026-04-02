# productionize — Claude Code Skill

Transform any codebase into production-grade, industry-standard code with one command.

## Usage
```
/productionize          # entire codebase
/productionize src/     # specific folder
/productionize src/api/users.ts  # single file
```

## What it does
4-phase transformation across 9 categories:
documentation · error handling · input validation · type safety · structured logging ·
security hardening · naming clarity · magic value extraction · contributor comments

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
