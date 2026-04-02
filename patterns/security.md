# Security Hardening Checklist

## S1 — Secrets (fix immediately)
- [ ] No hardcoded keys/passwords/tokens/connection strings in source
- [ ] .env not committed to git (.gitignore)
- [ ] All secrets via config.ts/py/go from env vars
- [ ] .env.example with placeholders
- [ ] Secrets never logged: `apiKeyPrefix: key.slice(0,4)+"..."`

Detect: `grep -rE "(password|api_key|secret)\s*=\s*['\"]" --include="*.ts" .`

## S2 — SQL Injection
```ts
// WRONG
`SELECT * FROM users WHERE email = '${email}'`
// CORRECT
db.query("SELECT * FROM users WHERE email = $1", [email])
```

## S3 — XSS
```ts
// WRONG: element.innerHTML = userInput
// CORRECT: element.textContent = userInput
// Or: element.innerHTML = DOMPurify.sanitize(userInput)
```

## S4 — Auth
- [ ] Every route has auth middleware or is explicitly marked public
- [ ] JWT secret 32+ chars, from env, has expiry claim
- [ ] Rate limiting on login/register/password-reset

## S5 — Error Responses
- [ ] Stack traces NEVER in API responses
- [ ] Same error for "not found" vs "wrong password" (prevent user enumeration)

## S6 — File Handling
```ts
const safe = path.resolve(UPLOAD_DIR, path.basename(userInput));
if (!safe.startsWith(UPLOAD_DIR)) throw new ValidationError("Invalid path");
```

## S7 — HTTP Headers
```ts
import helmet from "helmet";
app.use(helmet()); // sets X-Content-Type-Options, X-Frame-Options, HSTS, etc.
```

## S8 — Passwords & Dependencies
- [ ] bcrypt or argon2 — NEVER md5/sha1/sha256 alone
- [ ] No * or latest pins — run npm audit / pip-audit / govulncheck
- [ ] Lock files committed
