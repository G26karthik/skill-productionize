# Structure and coupling

Applies once something is classified as a seam in rules/00-production-orchestrator.md. None of this applies to a statement.

**Single responsibility, high cohesion.** One module, one reason to change. If you're explaining a function with "and," split it.

**Encapsulation.** Expose the interface, hide the implementation. Callers depend on what a thing does, never on how it does it internally.

**Depend on abstractions, not concrete implementations.** Inject what a seam needs (a client, a store, a clock) rather than instantiating it inside. This is what makes the seam testable without spinning up the real dependency. Don't do this for statements, a one-line stdlib call doesn't need an injected wrapper around itself.

**Open for extension, closed for modification.** Before hardcoding a new case into existing logic, ask: can this be added without editing what's already there? Composition over inheritance, a strategy object or a plugin entry over a growing if/elif chain, once there's more than one variant. With exactly one implementation and no second one in sight, a plain function is correct and an interface is premature.

**Test before you accept the design.** Can a real dependency be swapped for a fake one in a test without touching the seam's internals? If not, the coupling is too tight, fix that before adding more code on top of it.
