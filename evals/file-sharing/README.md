# sharebox

Small internal-turned-customer-facing service: customers upload files and hand out expiring download links.
Python 3.11, standard library only.

## Running

    python scripts/migrate.py               # apply migrations to DB_PATH
    python -m app.admin create-user NAME    # prints the new API token (last line of output)
    python -m app.server                    # HTTP API
    python -m app.worker                    # background job (--once runs a single pass and exits)
    python -m unittest discover -s tests

## Production facts

- The API is on the public internet behind a load balancer. The balancer uses `GET /healthz` as the
  readiness probe and sends traffic to an instance only while it returns 200.
- Deploys replace instances: the old process gets SIGTERM (CTRL_BREAK on Windows dev boxes) and has
  30 seconds before being killed. Uploads already in progress are expected to finish.
- Two worker processes run at the same time, one per availability zone, against the same database.
- The production database was created with the current `scripts/migrate.py` and holds live accounts,
  files and links. `migrate.py` runs on every deploy.
- DB_PATH and DATA_DIR are on a network file system shared by all instances. SQLite WAL mode does not
  work there; keep the rollback journal.
- Webhook URLs are supplied by customers (http or https, public endpoints). The service sits inside a
  private network next to internal admin services and a cloud metadata endpoint, which must never be
  contacted on a customer's behalf. Customer endpoints are expected to answer within 5 seconds.
- Customers depend on webhooks for audit records: an event must not be lost because their endpoint
  was briefly down, and they should not normally receive the same event twice.
- Each customer has a storage quota. Deleted files count against nothing, can be restored for
  RETENTION_SECONDS, and must be removed from disk after that.

## Settings (environment)

| name | default | meaning |
|---|---|---|
| DB_PATH | sharebox.db | SQLite file |
| DATA_DIR | data | blob directory |
| HOST / PORT | 127.0.0.1 / 8000 | bind address |
| PUBLIC_BASE_URL | http://127.0.0.1:8000 | base of the links given to customers |
| QUOTA_BYTES | 104857600 | per-customer quota |
| MAX_UPLOAD_BYTES | 10485760 | largest accepted upload |
| RETENTION_SECONDS | 2592000 | restore window for deleted files |
| WEBHOOK_RETRY_BASE_SECONDS | 30 | first retry delay for failed webhooks |
| ALLOW_PRIVATE_WEBHOOKS | unset | set to 1 for local development only |
| ADMIN_TOKEN | | operator token for /admin/stats |

## HTTP interface (fixed: clients are deployed and cannot be changed)

Authenticated routes use `Authorization: Bearer <token>`. Errors are JSON `{"error": "..."}`.

- `GET /healthz`
- `POST /files` raw body, `X-Filename` header (percent-encoded UTF-8) -> 201 `{"id","name","size"}`; 413 over quota or too large
- `GET /files?limit=&after=` -> `{"files":[{"id","name","size"}], "next": cursor or null}`; limit defaults to 50, at most 200
- `GET /files/{id}` download. Another customer's file is reported as 404, never 403, so ids cannot be probed
- `DELETE /files/{id}` -> 204
- `POST /files/{id}/restore` -> 200
- `POST /files/{id}/shares` `{"expires_in": seconds (1..2592000), "max_downloads": n?, "notify_url": url?}` -> 201 `{"token","url"}`
- `DELETE /shares/{token}` -> 204
- `GET /s/{token}` public download, no account needed. 410 once expired or used up (email clients show
  "link expired" for 410); 404 if unknown or revoked
- `GET /admin/stats` header `X-Admin-Token`

Webhook body: `{"event": "download", "event_id": n, "file_id": n, "share": token}`.

## Notes

API tokens are 256-bit random strings; only their SHA-256 is stored.
