# Portability and defense

Applies once something is classified as a seam in rules/00-production-orchestrator.md. None of this applies to a statement.

**Portability.** Use cross-platform primitives, pathlib over raw path string joins, language-standard path/file APIs over shelling out to OS-specific commands. Configuration comes from environment variables or a config file, never a hardcoded path or value that assumes one OS. If you can't verify it works on Linux, Windows, and Mac, don't assume it does, say so.

**Fail fast, fail safe, fail loud.** Validate at the boundary and reject bad input immediately, don't let it propagate. When something does fail, fail to a safe state, no partial writes, no half-applied state, and make the failure visible, a real error, not a silently swallowed exception or a default value standing in for an error.

**Least privilege.** Request and log only what the seam actually needs. No broad permission grants "in case." No logging of secrets, tokens, or full payloads when a request ID would do.

**Safe defaults.** When a config value or flag is missing, the default behavior is the conservative one, deny over allow, off over on, fail closed over fail open, never the convenient one.
