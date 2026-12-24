# tallybill

Small multi-tenant billing backend. Each tenant (a business) keeps customers and invoices, charges invoices through an external card gateway, and receives a webhook when one is paid.

## Production context

- About 300 tenants in production today; the database already holds their API keys, customers and invoices.
- Runs as two or more instances behind a load balancer, all sharing one SQLite database file on a local volume. The load balancer cuts requests after 30s.
- Deploys are rolling; the orchestrator sends SIGTERM and waits 30s.
- Node 22.13+, built-in modules only. Do not add dependencies.

## Running

    npm run migrate     # applies migrations/*.sql in name order
    npm start           # HTTP API and webhook worker in one process
    npm test

| Variable | Meaning |
|---|---|
| `PORT` | listen port (default 3000) |
| `DATABASE_PATH` | SQLite file (default `./tallybill.db`) |
| `ADMIN_TOKEN` | bearer token for `/admin` |
| `PAYMENT_GATEWAY_URL` | base URL of the card gateway |
| `WORKER_INTERVAL_MS` | how often the worker looks for webhooks to send (default 1000). Any delay between delivery attempts should be a multiple of this, so tests can run fast |
| `ALLOW_PRIVATE_WEBHOOKS` | `1` in development and tests: permits plain-http webhook targets on loopback |

## Public interface (fixed: tenants integrate against it)

Errors are `{"error": "message"}`. Tenant routes use `Authorization: Bearer <apiKey>`. API keys do not expire and tenants cannot be asked to rotate them.

| Route | Behaviour |
|---|---|
| `GET /healthz` | no auth, 200, body `ok` |
| `POST /admin/tenants` `{name}` | 201 `{tenantId, apiKey}` |
| `POST /v1/customers` `{name}` | 201 `{id}` |
| `POST /v1/invoices` `{customer_id, amount_cents, currency, memo?}` | 201 invoice. `amount_cents` is an integer. Zero is valid: free-plan tenants issue 0 statements |
| `GET /v1/invoices?q=&limit=` | `{invoices: [...]}`, newest first; `q` matches part of the memo |
| `GET /v1/invoices/:id` | invoice |
| `POST /v1/invoices/:id/pay` | 200 `{id, status: "paid"}`; 409 if void |
| `POST /v1/invoices/:id/void` | 200. Voiding a void invoice is also 200 (partner retry scripts rely on it); 409 if paid |
| `GET /v1/reports/summary` | `{count, paid_cents, open_cents}` |
| `PUT /v1/webhook` `{url}` | 200 |

An invoice is `{id, customer_id, amount_cents, currency, memo, status}` with status `open`, `paid` or `void`.

Webhook body: `{"event": "invoice.paid", "data": {"id": 12, "amount_cents": "1500"}}`. `amount_cents` is a **string** here; the first integrations were written that way.

## Card gateway

`POST {PAYMENT_GATEWAY_URL}/charges` with `{amount_cents, currency, reference}`. It answers 2xx when the charge succeeded and 4xx/5xx when it did not. It supports an `Idempotency-Key` header: repeated requests with one key charge at most once.
