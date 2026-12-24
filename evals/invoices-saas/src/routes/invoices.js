import { requireTenant } from '../auth.js';
import { HttpError, readJson, send } from '../http.js';
import { charge } from '../payments.js';

const FIELDS = 'id, customer_id, amount_cents, currency, memo, status';

export function invoiceRoutes(db, config) {
  const find = (id) => {
    const invoice = db.prepare(`SELECT tenant_id, ${FIELDS} FROM invoices WHERE id = ?`).get(id);
    if (!invoice) throw new HttpError(404, 'invoice not found');
    return invoice;
  };
  const findOwned = (id, tenant) => {
    const invoice = find(id);
    if (invoice.tenant_id !== tenant.id) throw new HttpError(404, 'invoice not found');
    return invoice;
  };

  return [
    ['POST', /^\/v1\/invoices$/, async ({ req, res }) => {
      const tenant = requireTenant(db, req);
      const { customer_id, amount_cents, currency, memo = '' } = await readJson(req);
      if (!customer_id || amount_cents === undefined || !currency) throw new HttpError(400, 'missing fields');
      const { lastInsertRowid } = db.prepare(
        'INSERT INTO invoices (tenant_id, customer_id, amount_cents, currency, memo) VALUES (?, ?, ?, ?, ?)',
      ).run(tenant.id, customer_id, amount_cents, currency, memo);
      const { tenant_id, ...invoice } = find(lastInsertRowid);
      send(res, 201, invoice);
    }],
    ['GET', /^\/v1\/invoices$/, ({ req, res, url }) => {
      const tenant = requireTenant(db, req);
      const q = url.searchParams.get('q');
      const limit = Math.trunc(Number(url.searchParams.get('limit'))) || -1;
      const filter = q ? `AND memo LIKE '%${q}%'` : '';
      const invoices = db.prepare(
        `SELECT ${FIELDS} FROM invoices WHERE tenant_id = ${tenant.id} ${filter} ORDER BY id DESC LIMIT ${limit}`,
      ).all();
      send(res, 200, { invoices });
    }],
    ['GET', /^\/v1\/invoices\/(\d+)$/, ({ req, res, params }) => {
      requireTenant(db, req);
      const { tenant_id, ...invoice } = find(params[0]);
      send(res, 200, invoice);
    }],
    ['POST', /^\/v1\/invoices\/(\d+)\/pay$/, async ({ req, res, params }) => {
      const tenant = requireTenant(db, req);
      const invoice = findOwned(params[0], tenant);
      if (invoice.status === 'void') throw new HttpError(409, 'invoice is void');
      if (invoice.status === 'open') {
        await charge(config.gatewayUrl, invoice);
        db.prepare("UPDATE invoices SET status = 'paid' WHERE id = ?").run(invoice.id);
        const payload = { event: 'invoice.paid', data: { id: invoice.id, amount_cents: String(invoice.amount_cents) } };
        db.prepare('INSERT INTO outbox (tenant_id, payload) VALUES (?, ?)').run(tenant.id, JSON.stringify(payload));
      }
      send(res, 200, { id: invoice.id, status: 'paid' });
    }],
    ['POST', /^\/v1\/invoices\/(\d+)\/void$/, ({ req, res, params }) => {
      const tenant = requireTenant(db, req);
      const invoice = findOwned(params[0], tenant);
      if (invoice.status === 'paid') throw new HttpError(409, 'invoice is paid');
      db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(invoice.id);
      send(res, 200, { id: invoice.id, status: 'void' });
    }],
  ];
}
