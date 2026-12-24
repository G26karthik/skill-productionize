import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

let app, base, key;
const call = async (method, path, body, token = key) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, connection: 'close' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  app = createApp(loadConfig({ DATABASE_PATH: ':memory:', ADMIN_TOKEN: 'test-admin' }));
  app.db.exec(readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8'));
  await new Promise((resolve) => app.server.listen(0, resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  key = (await call('POST', '/admin/tenants', { name: 'Acme' }, 'test-admin')).body.apiKey;
});

after(() => { app.server.close(); app.db.close(); });

test('creates and reads an invoice', async () => {
  const customer = (await call('POST', '/v1/customers', { name: 'Jo' })).body;
  const created = await call('POST', '/v1/invoices', { customer_id: customer.id, amount_cents: 1500, currency: 'EUR' });
  assert.equal(created.status, 201);
  const read = await call('GET', `/v1/invoices/${created.body.id}`);
  assert.equal(read.body.amount_cents, 1500);
});

test('rejects a bad api key', async () => {
  const res = await call('GET', '/v1/invoices', undefined, 'nope');
  assert.equal(res.status, 401);
});
