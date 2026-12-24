# Production rules

Copy this file into your project, or paste it into the `AGENTS.md` you already have. It works alone.

Before you write or change code, decide which kind it is:

- **Statement**: one caller, no boundary, no shared state, no untrusted input. Write the fewest
  lines that are correct. No interface, wrapper or config.
- **Seam**: crosses a process, network, team or trust boundary, touches shared state, or has a
  side effect that cannot be undone. Apply the rules below.

For a seam:

- Check input where it enters, including the allowed values. A signature or login does not make
  the values valid.
- For every ID from a client, check that this caller may touch that object.
- Give each remote call a timeout. Retry only harmless repeats, at one layer, at most 3 attempts.
  Send one stored idempotency key for all attempts of an operation that has a side effect.
- After a timeout the outcome is unknown. Keep a record that can be settled later.
- Use one conditional write or a unique constraint instead of read, decide, write.
- Give every list, queue, cache and fan-out a maximum.
- Login, permissions, money and deletes fail closed. Optional features and config refresh keep the
  last good value.
- Never report success after a failure. Keep secrets, personal data and exception text out of
  logs and replies.
- Do not rename or drop a column in the release that changes the code using it.
- Get the choices right that are hard to change later: IDs, the customer key on each row, API shape,
  UTC time, and money as integers or decimals.

Take load and data sizes from the project. If they are unknown, say so. Do not invent them.

Work is done when the changed behaviour, including its error path, was run and the output seen.
If something could not be run, say "not run" and why. Do not loosen a test to make it pass.
