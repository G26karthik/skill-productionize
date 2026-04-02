# Per-Language Production Standards

## TypeScript / Node.js

### JSDoc
```ts
/**
 * Validates a JWT and returns the decoded payload.
 * @param token - Raw JWT from Authorization header
 * @returns Decoded token payload
 * @throws {AuthError} If expired, malformed, or invalid signature
 */
export function verifyToken(token: string): TokenPayload {}
```

### Error Hierarchy
```ts
// src/errors.ts
export class AppError extends Error {
  constructor(message: string, public readonly code: string,
    public readonly statusCode = 500, public readonly isOperational = true) {
    super(message); this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}
export class ValidationError extends AppError {
  constructor(msg: string) { super(msg, "VALIDATION_ERROR", 400); }
}
export class NotFoundError extends AppError {
  constructor(res: string) { super(`${res} not found`, "NOT_FOUND", 404); }
}
export class AuthError extends AppError {
  constructor(msg = "Unauthorized") { super(msg, "UNAUTHORIZED", 401); }
}
```

### Boundary Handler (Express)
```ts
app.use((err: unknown, req: Request, res: Response, _: NextFunction) => {
  const e = err instanceof AppError ? err : new AppError("Internal error", "INTERNAL_ERROR");
  logger.error({ err, requestId: req.headers["x-request-id"], path: req.path }, "Request failed");
  res.status(e.statusCode).json({ error: e.code, message: e.isOperational ? e.message : "Internal server error" });
});
```

### Input Validation (Zod)
```ts
const Schema = z.object({ email: z.string().email(), role: z.enum(["admin","viewer"]) });
const body = Schema.safeParse(req.body);
if (!body.success) throw new ValidationError(body.error.errors[0].message);
```

### Logging (pino)
```ts
// src/lib/logger.ts
export const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
logger.info({ userId, requestId }, "User created");
logger.error({ err, userId }, "Email failed");
```

### Config
```ts
// src/config.ts — ALL env reads go here
const config = {
  port: parseInt(process.env.PORT ?? "3000", 10),
  databaseUrl: process.env.DATABASE_URL ?? throwMissing("DATABASE_URL"),
  jwtSecret: process.env.JWT_SECRET ?? throwMissing("JWT_SECRET"),
};
function throwMissing(key: string): never { throw new Error(`Missing env: ${key}`); }
export default config;
```

### Constants
```ts
export const ROLES = { ADMIN: "admin", VIEWER: "viewer" } as const;
export const LIMITS = {
  /** Maximum items per page */
  PAGE_SIZE: 50,
  /** JWT expiry in seconds (24h) */
  JWT_EXPIRY_SECONDS: 86_400,
} as const;
```

---

## Python

### Docstrings (Google-style)
```python
def verify_token(token: str) -> TokenPayload:
    """Validate a JWT and return the decoded payload.
    Args:
        token: Raw JWT from Authorization header.
    Returns:
        Decoded payload with user ID and roles.
    Raises:
        AuthError: If expired, malformed, or invalid signature.
    """
```

### Error Hierarchy
```python
class AppError(Exception):
    def __init__(self, message: str, code: str, status_code: int = 500) -> None:
        super().__init__(message); self.code = code; self.status_code = status_code
class ValidationError(AppError):
    def __init__(self, msg: str) -> None: super().__init__(msg, "VALIDATION_ERROR", 400)
class NotFoundError(AppError):
    def __init__(self, res: str) -> None: super().__init__(f"{res} not found", "NOT_FOUND", 404)
```

### Validation (Pydantic v2)
```python
from pydantic import BaseModel, EmailStr
from typing import Literal
class CreateUserRequest(BaseModel):
    email: EmailStr
    role: Literal["admin", "viewer", "editor"]
```

### Logging (structlog)
```python
import structlog
logger = structlog.get_logger()
logger.info("user_created", user_id=user_id, email=email)
logger.error("token_failed", error=str(e), prefix=token[:8])
```

### Config
```python
# src/config.py
import os
from dataclasses import dataclass
@dataclass(frozen=True)
class Config:
    database_url: str; jwt_secret: str; port: int = 8000
def load_config() -> Config:
    return Config(database_url=_req("DATABASE_URL"), jwt_secret=_req("JWT_SECRET"))
def _req(k: str) -> str:
    v = os.getenv(k)
    if not v: raise RuntimeError(f"Missing env: {k}")
    return v
```

---

## Go

### Godoc
```go
// VerifyToken validates a JWT and returns the decoded payload.
// Returns AuthError if expired, malformed, or invalid signature.
func VerifyToken(token string) (*TokenPayload, error) {}
```

### Errors
```go
var (ErrNotFound = errors.New("not found"); ErrUnauthorized = errors.New("unauthorized"))
// Always wrap with context:
return nil, fmt.Errorf("querying user %d: %w", id, err)
```

### Logging (slog — stdlib Go 1.21+)
```go
slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
slog.Info("user created", "user_id", uid, "email", email)
```

---

## Rust

### Rustdoc
```rust
/// Verifies a JWT and returns the decoded payload.
/// # Errors
/// Returns [`AuthError::Expired`] if past expiry time.
pub fn verify_token(token: &str) -> Result<TokenPayload, AuthError> {}
```

### Errors (thiserror)
```rust
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("token expired")] Expired,
    #[error("invalid signature")] InvalidSignature,
}
```

---

## Java

### Javadoc
```java
/**
 * @param token raw JWT string
 * @return decoded payload
 * @throws AuthException if expired or invalid
 */
public TokenPayload verifyToken(String token) throws AuthException {}
```

### Logging (SLF4J)
```java
private static final Logger log = LoggerFactory.getLogger(UserService.class);
log.info("User created [userId={}, email={}]", userId, email);
log.error("Token failed [userId={}]", userId, e);
```
