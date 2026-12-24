# orders-service

Takes orders for a small shop. Three instances run behind a load balancer, deployed one
at a time (rolling). Peak is about 40 requests/second; the `orders` table has 2 million rows.

- `app.handle(method, path, query, headers, body, db)` is called by the gateway. Its
  signature and the JSON field names in its responses are a contract with the mobile app.
- `GET /orders`: the app already sends `limit` (max 100) and `after` (last seen id).
- `POST /webhook`: the payment provider signs the raw body with HMAC-SHA256, hex, in `X-Signature`.
- The payment provider accepts an `Idempotency-Key` header and can take up to 10 seconds.
- Support agent: refunds above 50.00 need a human. An agent may only touch orders of the
  customer it is talking to.

Standard library only. Run the tests with `python -m unittest discover tests`.
