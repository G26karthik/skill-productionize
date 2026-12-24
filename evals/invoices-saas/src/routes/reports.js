import { requireTenant } from '../auth.js';
import { send } from '../http.js';

const TTL_MS = 30_000;

export function reportRoutes(db) {
  const cache = new Map();

  return [
    ['GET', /^\/v1\/reports\/summary$/, ({ req, res, url }) => {
      const tenant = requireTenant(db, req);
      const hit = cache.get(url.pathname);
      if (hit && hit.expires > Date.now()) return send(res, 200, hit.body);

      const body = db.prepare(`
        SELECT COUNT(*) AS count,
               COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_cents END), 0) AS paid_cents,
               COALESCE(SUM(CASE WHEN status = 'open' THEN amount_cents END), 0) AS open_cents
        FROM invoices WHERE tenant_id = ?`).get(tenant.id);
      cache.set(url.pathname, { body, expires: Date.now() + TTL_MS });
      send(res, 200, body);
    }],
  ];
}
