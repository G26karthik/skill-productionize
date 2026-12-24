# Reliability

Apply an item only where the code has the problem. The last lines say how to prove a fix.

## Remote calls

- Every network, database and subprocess call has a timeout, shorter than its caller's. Many
  clients have none by default, including Python `urllib` and `requests` and Go's `http.Client`.
- Retry only errors that can pass by themselves (connection failure, 429, 5xx), and only when a
  repeat is harmless. At most 3 attempts in total, with exponential backoff and random jitter.
  Respect `Retry-After`. Never retry a decline or a validation error.
- Retry at one layer. Check whether the SDK already retries before you add a loop: 4 attempts
  at 3 layers is 64 calls to a struggling database.
- A call with a side effect sends an idempotency key. Create the key once per operation and store
  it, so that every attempt, and a later rerun, uses the same one.
- Tell "it failed" from "we do not know". After a decline, undo the reservation. After a timeout,
  keep a `pending` record and settle it later. Do not release the stock, and do not tell the
  user that nothing happened.
- Do not hold a database transaction or lock open while you wait for a remote call.

## Shared state

- Replace read, decide, write with one conditional write, then check the affected row count:
  `UPDATE products SET stock = stock - 1 WHERE sku = ? AND stock > 0`. A unique constraint or a
  version column does the same job for inserts and edits.
- For a purchase or booking: reserve, commit, call the provider, then confirm or release.
- Queues and webhooks deliver twice and out of order. Store the event ID in the same transaction
  as its effect, and accept only allowed state changes.
- A cleanup job checks again, at the moment of deletion, that the item is not in use.

## Growth

- Give every list, search and export a page size with a hard maximum. Prefer
  `WHERE id > ? ORDER BY id LIMIT ?` to a growing `OFFSET`.
- Give queues, caches, request bodies and parallel fan-out a limit too. When full, refuse early
  with 429 or 503 instead of queueing forever.
- Look for a query or remote call inside a loop.
- A new limit can cut off callers that relied on getting everything. If you cannot rule that out, add
  paging now and set the hard maximum well above today's largest reply, so that one request can never
  take the service down. List the lower limit for a human.

## When something breaks

- **Fail closed** for login, permissions, validation, money and deletes: refuse, and roll the
  whole operation back.
- **Degrade** for optional features and for config or flag refresh: keep the last good value, log
  it, carry on. Crashing on a bad config file has caused global outages.
- Check generated config and data files like user input. An empty or missing filter on a delete
  is an error, never "everything".
- Bulk deletes and overwrites have a dry run, a maximum count that aborts the job, and batches.
- Each `catch` recovers, or adds context and rethrows with the original cause, or is the outermost
  handler. None returns success.
- Write files to a temporary name, then rename.

## Proving it

- Timeouts and retries: replace the transport with one that hangs, resets or returns 402. Assert
  on the number of calls, the key sent and the state left behind.
- Races: run more parallel callers than there is stock, against a real database file or container.
- Limits: insert more rows than the maximum, and ask for more than the maximum.
