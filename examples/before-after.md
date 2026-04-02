# Before / After Examples

## TypeScript API Handler

### BEFORE
```ts
router.post("/login", async (req, res) => {
  const { email, password } = req.body;
  const user = await db.query(`SELECT * FROM users WHERE email = '${email}'`);
  if (!user) { res.status(404).send("not found"); return; }
  if (user.password != password) { res.status(401).send("wrong password"); return; }
  const token = jwt.sign({ id: user.id }, "secret123", { expiresIn: "7d" });
  console.log("user logged in: " + email);
  res.json({ token });
});
```

### AFTER
```ts
/**
 * @file auth.routes.ts
 * @description Authentication routes: login, logout, token refresh.
 * @module routes/auth
 */
const LoginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

// NOTE: Returns 401 for both "not found" and "wrong password" to prevent user enumeration.
router.post("/login", async (req, res, next) => {
  try {
    const body = LoginSchema.safeParse(req.body);
    if (!body.success) throw new ValidationError(body.error.errors[0].message);
    const { email, password } = body.data;

    // LEGACY: Raw query — ORM lacks case-insensitive email lookup in current pg version.
    // TODO(team): Migrate to prisma.user.findFirst after upgrading to pg 15.
    const user = await db.query(
      "SELECT id, email, password_hash FROM users WHERE lower(email)=lower($1)",
      [email] // parameterized — SQL injection safe
    );

    if (!user || !(await comparePassword(password, user.password_hash))) {
      logger.warn({ email }, "Invalid login attempt");
      throw new AuthError("Invalid email or password");
    }

    const token = signToken({ userId: user.id }); // secret from config, not hardcoded
    logger.info({ userId: user.id }, "User logged in");
    res.json({ token });
  } catch (err) { next(err); }
});
```

---

## Magic Values → Constants

### BEFORE
```ts
if (user.role === "admin") {
  if (items.length > 100) throw new Error("Too many");
  setTimeout(processQueue, 30000);
}
```

### AFTER
```ts
// src/constants.ts
export const ROLES = { ADMIN: "admin", VIEWER: "viewer" } as const;
export const LIMITS = {
  /** Maximum items in a single batch */
  MAX_BATCH_SIZE: 100,
} as const;
export const INTERVALS = {
  /** Queue processing delay (ms) — avoids DB connection spikes under load */
  QUEUE_PROCESS_DELAY_MS: 30_000,
} as const;

// Usage:
if (user.role === ROLES.ADMIN) {
  if (items.length > LIMITS.MAX_BATCH_SIZE)
    throw new ValidationError(`Batch cannot exceed ${LIMITS.MAX_BATCH_SIZE} items`);
  setTimeout(processQueue, INTERVALS.QUEUE_PROCESS_DELAY_MS);
}
```
