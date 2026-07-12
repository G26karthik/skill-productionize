# Maintainability and handoff

Applies once something is classified as a seam in rules/00-production-orchestrator.md. None of this applies to a statement.

**The intern-on-vacation test.** Write the test suite as if you're handing this seam to someone else and going dark for two weeks. The test should fail loudly if they break the behavior. "Works on my machine" is not a test.

**Pure functions where the seam allows it.** Separate business logic from I/O. A function that decides should not be the same function that reads the file, calls the network, or writes the DB. This is what makes the decision part testable without mocking the world.

**Self-documenting over self-explained.** Name things so the next reader doesn't need a comment to know what a function does. Reserve comments for why, not what — the same job the contributor tags (NOTE/LEGACY/WARN, see SKILL.md) already do for intentional shortcuts.

**No abstraction without a second user.** Reusable and extensible doesn't mean speculative. Build the extension point when there are two real cases, not when you imagine a third one might show up someday. Still YAGNI, applied to structure instead of features.
