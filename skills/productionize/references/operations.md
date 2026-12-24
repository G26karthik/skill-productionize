# Operations

For code that gets deployed (T2 and T3). Do not add any of this to a library or a CLI.

## Changing data and formats

- Never rename, drop or retype a column in the same release as the code that needs it. Split it:
  add the new column, write both, backfill, switch reads, and drop the old one in a later release.
- The same goes for message formats, cache entries and API fields: ship the reader before the writer.
- On a large table, build indexes without blocking writes, set a lock timeout, and backfill in
  batches outside the schema change.
- The migration tool records what it has applied. If it runs every file each time, the first
  `ALTER TABLE` breaks the deploy after it.
- If an unsafe migration has not run yet, you may rewrite it. If it may have run, add a new one.
- Say how to roll back. If a step cannot be undone, say so.

## Starting and stopping

- Check required settings at startup and name the one that is missing. An optional dependency
  that is down must not block startup.
- Liveness asks "is this process stuck?" and never calls a database or another service. Otherwise
  one slow dependency restarts every instance. Readiness covers only what the service cannot
  work without.
- On SIGTERM: stop taking work, finish or hand back what is running, close connections, then exit
  within the platform's grace period.
- Database clients have a pool limit and a statement timeout. Pool size times instances stays
  below what the database allows.

## Seeing what happens

- For each route and each dependency, record rate, errors and duration. If the framework has
  OpenTelemetry auto-instrumentation, prefer that to handwritten metrics.
- Label with the route template (`/orders/{id}`), never the raw URL or a user ID.
- Put a request or trace ID in every log line and error reply.
- Background jobs report their last success. A job that silently stops is an outage.
- T3: alert on symptoms users feel, against a target a human agreed to. Propose the target. Do
  not present a number you made up as policy.

## Building and releasing

- CI runs the tests, linter and type checker, and fails when they fail. Extend the pipeline that
  exists. If there is none, propose the smallest one for the host the repo is on.
- If the project ships a container: small base image pinned by digest, non-root user, an
  ignore file for the build, no secrets in layers. If it does not ship one, do not add one.
- Risky new behaviour goes behind a flag that is off by default, and has a tested way back.

## For humans, not for you

List these when the tier needs them. Never report them as done: service level targets and error
budgets, on-call and escalation, restore drills, load tests at real volume, capacity numbers,
staged rollout, dependency failover drills, and who owns the service.
