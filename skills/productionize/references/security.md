# Security

Apply an item only where the code has the problem.

## Access

- Every route is authenticated or deliberately public.
- For every ID that comes from a client, check that this caller may touch that object. Being
  logged in is not enough. This is the most common serious flaw, and scanners miss it.
- Accept named fields only. Never copy a request body onto a record.

## Input

- SQL uses parameters. Programs are started with a list of arguments, never one joined string. HTML output is encoded for where it
  lands: element, attribute, URL or script.
- File paths: resolve the full path, then check that it is inside the allowed directory by path
  component (`is_relative_to`, `path.relative`). A plain prefix check lets `/data-private` pass
  for `/data`.
- URLs from users: allow known hosts, and block private and link-local addresses after DNS lookup
  and after each redirect.
- Values with a fixed set (status, role, sort column) are checked against that set, even when
  the sender is trusted or the message is signed.
- Never unpickle, evaluate as code or load unsafe YAML from outside.

## Webhooks and tokens

- Verify the signature over the raw body before parsing it, with a constant-time comparison.
- If the secret is missing or still a placeholder, refuse to start or refuse the request.
- Reject old timestamps and event IDs you have already handled.
- Tokens expire, and the verifier fixes the algorithm.
- API keys and session tokens are stored as hashes (SHA-256 is enough for long random keys) and shown
  once. Start with new ones, and accept old ones until they are converted.
- Hash passwords with argon2id, scrypt or bcrypt. Reply the same way for an unknown user and a
  wrong password, and limit the rate of attempts.

## Secrets and leaks

- No secrets or usable defaults in source. Read them from where the project already keeps
  settings, and stop with a clear message if one is missing.
- A secret that was ever committed is burned. Remove it, and ask the human to rotate it.
- Error replies carry a stable code and a request ID. No exception text, SQL or stack trace.
- Logs carry IDs. No tokens, card data, passwords, email addresses or whole request bodies.
- Log user text as a structured field or escape its line breaks, so that nobody can forge entries.

## Dependencies and CI

- Commit the lockfile, and have CI use exactly those versions and fail when the lockfile is out of date.
- Before adding a package, check its registry page, source repository and age. Models invent
  package names, and attackers register them.
- Wait a few days before taking a new release, unless it fixes a hole you are exposed to.
- Workflows: read-only permissions at the top, third-party actions pinned to a full commit
  SHA, no `pull_request_target` job that checks out the pull request's code, no shared cache in
  release jobs. If you cannot look up the right SHA, list it for a human. Never guess one.
- Publish with a short-lived OIDC identity, not a stored key. Provenance shows where a package was built, not that
  it is safe.
- No step hides a failure or lets the job carry on after one.

If the project has scanners for secrets, code, dependencies or workflows, run them. Ask before you add one.
