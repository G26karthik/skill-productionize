# Language notes

Traps that pass review. The project's own conventions win over anything here.

## Any language, listed or not

Every language makes some mistakes easy and others hard. Before you edit one, answer these from its
official docs and the project's code, not from habit in another language:

1. **Waiting.** What is the default time limit of its network, database and process calls? Often none.
2. **Failure.** How can an error vanish: an ignored return value, an empty handler, a task nobody waits for?
3. **Sharing.** What may two threads, tasks or requests touch at once, and what happens to work that is cancelled?
4. **Numbers.** Does integer arithmetic wrap, lose precision or raise? What type holds money?
5. **Absence.** What does a missing value do: crash, become zero, or turn a condition false?
6. **Equality.** Does comparison convert types? Is there a constant-time comparison for secrets?
7. **Cleanup.** What closes files, connections and locks when an error interrupts the code?
8. **Proof.** How does its test tool report a failed assertion, and how does that differ from a crash?

## TypeScript and JavaScript

- `fetch` waits for minutes. Pass `signal: AbortSignal.timeout(ms)`.
- Zod 4 has `error.issues`. `error.errors` was removed, so old snippets crash on bad input.
- Express 4 does not catch a rejected promise in an async handler; Express 5 does. Check the version.
- Keep the cause: `throw new Error("loading user", { cause: err })`.
- Every promise is awaited, returned, or has a `.catch`. Turn on `no-floating-promises`.
- `Number("")` is 0 and `parseInt("12abc")` is 12. Check numbers from outside with a schema.
- Validate at the boundary and derive the type from the schema. `as T` on parsed JSON checks nothing.

## Python

- `urllib` and `requests` have no default timeout.
- Use `raise X(...) from err` to add context, and `logger.exception` in the outermost handler.
- `except Exception: pass` hides bugs. Catch the error you expect.
- `assert` disappears in optimised mode. Do not use it for validation.
- Use `Decimal` or integer cents for money, and `datetime` values that carry `UTC` for time.
- Compare secrets with `hmac.compare_digest`. Pass `subprocess` a list, not a string for the shell.
- In `asyncio`, keep a reference to each task or use `TaskGroup`, and never swallow `CancelledError`.

## Go

- The zero `http.Client` and `http.Server` have no timeouts. Set `Timeout` and `ReadHeaderTimeout`.
- Pass `ctx` through, and use the `Context` form of database calls.
- Wrap with `%w`, and test with `Is` or `As` from the `errors` package.
- Check `rows.Err()` after the loop. Check the error from `Close` on files you wrote.
- Every goroutine has a way to end. Run tests with the race detector on.

## Rust

- No `unwrap`, `expect` or unchecked index on loaded data, config or network input.
- Wrap remote calls in `tokio::time::timeout`. Do not hold a std lock across `.await`.
- Release builds wrap on integer overflow. Use `checked_*` for sizes and money.

## Java and Kotlin

- `HttpClient` needs both `connectTimeout` and a timeout on each request.
- Close resources with try-with-resources or `use`. Restore the flag after `InterruptedException`.
- Pass the exception as the last logger argument, so that the stack trace is kept.
- Use `BigDecimal` made from a string for money.
- Kotlin: `runCatching` also catches `CancellationException`. Rethrow it in coroutines.

## C#

- `HttpClient` stops after 100 seconds by default. A long-lived one also needs `PooledConnectionLifetime`, or it never sees a DNS change.
- An exception in an `async void` method cannot be caught and ends the process.
- One `DbContext` cannot run two queries at once, so no `Task.WhenAll` over it.
- With EF Core retries on, your own transaction must run whole inside `CreateExecutionStrategy().ExecuteAsync`.
- A commit that fails may still have been saved. Check before you repeat it.
- `ExecuteUpdate` and `ExecuteDelete` act at once, outside change tracking and `SaveChanges`.

## Ruby

- In a regular expression, `^` and `$` match at every line. Validate with `\A` and `\z`.
- `raise ActiveRecord::Rollback` in a nested transaction undoes nothing without `requires_new: true`.
- `update_columns` skips validations and callbacks.
- A job queued inside a transaction can run before the commit. Queue it after the commit.
- `rescue Exception` also catches shutdown signals. Use `StandardError`.

## PHP

- `==` and `in_array` compare numeric strings as numbers. Use `===`, the strict flag, and `hash_equals` for secrets.
- The `curl_exec` function has no total time limit by default, and an HTTP 500 is not an error to it. Laravel's `Http` does not throw on one either.
- Never `unserialize` outside data, even with a list of allowed classes.
- A Laravel worker's time limit must be shorter than `retry_after`, or a job runs twice.
- Mass updates and deletes in Eloquent fire no model events.

## C and C++

- `snprintf` returns the length it wanted, not what it wrote. Adding that to an offset runs past the buffer.
- `count * size` can wrap before `malloc` sees it. Check first.
- `write` can be partial, and a disk error may show only at `fsync` or `close`.
- `push_back` can invalidate every reference and iterator into the vector.
- Destroying a `std::thread` that was not joined ends the program.

## Swift

- Resume a continuation exactly once. Never means a hang, twice is undefined.
- Actor state can change across every `await`. Check it again afterwards.
- `URLSession` allows a whole transfer 7 days by default. Set `timeoutIntervalForResource`.

## Dart

- Integers lose precision above 2^53 when compiled for the web.
- `HttpClient.connectionTimeout` is null by default.
- After an `await` in a widget, check `mounted` before you use its context.

## Elixir and Scala

- Elixir: `String.to_atom` on outside text fills a table that is never emptied.
- Elixir: `Task.async_stream` stops the caller when one task passes 5 seconds, unless told otherwise.
- Scala: blocking calls on the global `ExecutionContext` starve everything else on it.

## SQL (PostgreSQL)

- `NOT IN` over a list that contains NULL is never true. Use `NOT EXISTS`.
- A plain `CREATE INDEX` blocks writes. One built with `CONCURRENTLY` that fails leaves an invalid index behind.
- `lock_timeout` has no limit by default, so one waiting `ALTER TABLE` holds up every query after it.
- Serializable transactions fail by design now and then. The caller has to try again.

## Shell scripts

- Exit-on-error does not work inside a function that is used as a condition.
- A failure on the left of a pipe, or inside a declaration with `local`, is lost unless you check for it.
- An unset variable in a path to delete can point at the root. Make the script stop when it is empty.
- Check that changing folder worked before the next step.
