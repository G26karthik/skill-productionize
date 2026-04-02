# Error Handling Playbook

## The Three Layers
```
BOUNDARY (route/CLI/queue)  →  catch all, log fully, return safe response
SERVICE / DOMAIN            →  catch specific, wrap + rethrow with context
DATA / INFRASTRUCTURE       →  translate driver errors to domain errors
```

## Never Do This
```ts
try { await send(); } catch (e) {}                    // silently swallowed
try { await send(); } catch (e) { console.log(e); }   // caller thinks success
res.status(500).json({ error: err.stack });            // leaks internals
```

## Do This Instead
```ts
// Boundary handler
app.use((err: unknown, req: Request, res: Response, _: NextFunction) => {
  const e = err instanceof AppError ? err : new AppError("Internal error", "INTERNAL_ERROR");
  logger.error({ err, path: req.path, requestId: req.headers["x-request-id"] }, "Failed");
  res.status(e.statusCode).json({ error: e.code, message: e.isOperational ? e.message : "Internal server error" });
});

// Domain function with context
async function getUser(id: string): Promise<User> {
  try {
    const row = await db.query("SELECT * FROM users WHERE id=$1", [id]);
    if (!row) throw new NotFoundError(`User ${id}`);
    return row;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    throw new AppError(`Failed to fetch user ${id}`, "DB_ERROR", 500, false);
  }
}

// Fire-and-forget must handle rejection
sendEmail(user.email).catch((err) => {
  logger.warn({ err, email: user.email }, "Email failed — non-critical");
});
```
