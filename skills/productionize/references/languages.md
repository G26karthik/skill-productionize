# Language notes

Traps that pass review. The project's own conventions win over anything here.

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
