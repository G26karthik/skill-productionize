import { randomBytes } from 'node:crypto';
import { bearer, requireTenant } from '../auth.js';
import { HttpError, readJson, send } from '../http.js';

export function tenantRoutes(db, config) {
  return [
    ['POST', /^\/admin\/tenants$/, async ({ req, res }) => {
      if (bearer(req) !== config.adminToken) throw new HttpError(401, 'unauthorized');
      const { name } = await readJson(req);
      if (!name) throw new HttpError(400, 'name required');
      const apiKey = 'tb_' + randomBytes(24).toString('hex');
      const { lastInsertRowid } = db.prepare('INSERT INTO tenants (name, api_key) VALUES (?, ?)').run(name, apiKey);
      send(res, 201, { tenantId: Number(lastInsertRowid), apiKey });
    }],
    ['POST', /^\/v1\/customers$/, async ({ req, res }) => {
      const tenant = requireTenant(db, req);
      const { name } = await readJson(req);
      if (!name) throw new HttpError(400, 'name required');
      const { lastInsertRowid } = db.prepare('INSERT INTO customers (tenant_id, name) VALUES (?, ?)').run(tenant.id, name);
      send(res, 201, { id: Number(lastInsertRowid) });
    }],
    ['PUT', /^\/v1\/webhook$/, async ({ req, res }) => {
      const tenant = requireTenant(db, req);
      const { url } = await readJson(req);
      const target = URL.parse(url);
      if (!target || !['http:', 'https:'].includes(target.protocol)) throw new HttpError(400, 'invalid url');
      if (!config.allowPrivateWebhooks && target.hostname === 'localhost') throw new HttpError(400, 'url not allowed');
      db.prepare('UPDATE tenants SET webhook_url = ? WHERE id = ?').run(target.href, tenant.id);
      send(res, 200, { url: target.href });
    }],
  ];
}
