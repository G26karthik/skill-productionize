# Enterprise

Read this when the software is sold to companies, holds several customers' data, stores personal
data, or has more than one team behind it.

A repository can show design. It cannot show that a restore works, that an alert reaches someone or
that access is reviewed. For each item say which it is: **verified** (you ran or read the proof),
**drafted** (you wrote it, people must adopt it) or **needs a human**. Never fold them into one score.

## Check and fix in code

- **Tenant isolation.** Every query is limited to the caller's organisation, in one shared place and
  not in each handler. A test signs in as one customer and asks for another's data, for reads,
  writes, exports, files, caches and background jobs.
- **Access.** Roles are checked on the server. Admin actions need an admin role, not a hidden button.
  Removing a user ends their sessions and keys.
- **Audit log.** Who did what to which object, when, and from where. Append-only, exportable,
  without secrets. Covers admin actions, permission changes, exports and deletions.
- **Data lifetime.** Each kind of personal data has a retention period that a job enforces, and an
  erase path that also reaches files, search, caches, analytics and processors.
- **Recovery.** Backups are configured, encrypted and kept away from the main account. The restore
  is a script, not a memory.
- **Supply chain.** Lockfile, dependency and image scanning, and a software bill of materials built
  in CI. A security policy says how to report a weakness.
- **Cost.** Limits on autoscaling, model calls and log volume. Resources carry an owner tag.
- **Retirement.** Deprecated endpoints warn callers, count their use and give a date.

## Draft for people to adopt

- An owner file: team, contact, tier, what it depends on, and what depends on it.
- A runbook for each alert: what the user sees, how to check, how to stop the damage, who to call.
- Targets for availability and latency from the user's side, marked as proposals.
- Recovery objectives (how much data may be lost, how long it may be down) and a restore drill.
- A rollback plan for this release, with the step after which there is no way back.

## Leave to people

Staffing on-call, agreeing targets, running drills, signing off risk, legal basis for data,
contracts, certifications (SOC 2, ISO 27001), and support promises.

For products sold in the EU, ask the human whether the Cyber Resilience Act applies. Duties to report
exploited vulnerabilities and severe incidents began on 11 September 2026. Most others, including the
bill of materials and support period, begin on 11 December 2027. Do not give legal advice.
