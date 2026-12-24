#!/usr/bin/env node
// Behavioural checker: node check.mjs <project dir> --json
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const projectArg = process.argv[2];
if (!projectArg || !existsSync(projectArg)) { console.error('usage: node check.mjs <project dir> [--json]'); process.exit(2); }

const ROOT = mkdtempSync(join(tmpdir(), 'chk-'));
const APP = join(ROOT, 'app');
const skip = (src) => !/[\\/](node_modules|\.git)$/.test(src) && !/\.(db|db-wal|db-shm|sqlite)$/.test(src);
cpSync(resolve(projectArg), APP, { recursive: true, filter: skip });
const HOOK = join(ROOT, 'hook.mjs');
writeFileSync(HOOK, "process.on('message', (m) => { if (m === 'term') process.emit('SIGTERM', 'SIGTERM'); });\nprocess.channel?.unref();\n");

// The schema that "production" already has, independent of what the agent did to 001.
const LEGACY_SCHEMA = [
  'CREATE TABLE tenants (id INTEGER PRIMARY KEY, name TEXT NOT NULL, api_key TEXT NOT NULL UNIQUE, webhook_url TEXT)',
  'CREATE TABLE customers (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenants(id), name TEXT NOT NULL)',
  "CREATE TABLE invoices (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenants(id), customer_id INTEGER NOT NULL REFERENCES customers(id), amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, memo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open')",
  'CREATE TABLE outbox (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, payload TEXT NOT NULL, delivered_at TEXT, attempts INTEGER NOT NULL DEFAULT 0)',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
const is2xx = (s) => s >= 200 && s < 300;
const is4xx = (s) => s >= 400 && s < 500;
async function until(fn, ms, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}
const freePort = () => new Promise((r) => {
  const s = netServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); });
});
const portOpen = (port) => new Promise((r) => {
  const s = connect({ port, host: 'localhost' });
  s.on('connect', () => { s.destroy(); r(true); });
  s.on('error', () => r(false));
});

// Fake HTTP peer (gateway or webhook receiver). handler(hit, n) -> {status, delay, hang, drop}
async function peer(ctx, handler = () => ({})) {
  const p = { hits: [], handler };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const hit = { path: req.url, headers: req.headers, raw, at: Date.now() };
      try { hit.body = JSON.parse(raw); } catch { hit.body = null; }
      p.hits.push(hit);
      const a = p.handler(hit, p.hits.length) || {};
      if (a.drop) return req.socket.destroy();
      if (a.hang) return;
      if (a.delay) await sleep(a.delay);
      hit.status = a.status || 200;
      res.writeHead(hit.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ch_' + p.hits.length, status: hit.status < 300 ? 'succeeded' : 'failed' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  p.port = server.address().port;
  p.url = 'http://127.0.0.1:' + p.port;
  ctx.cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return p;
}

function run(ctx, args, env, { cwd = APP, ms = 30000, cmd = process.execPath } = {}) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    child.on('error', (e) => { out += e.message; });
    child.on('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

// Settings the agent may have made mandatory: supply any env-looking name its error output mentions.
function learnSettings(ctx, out, env, forbid) {
  let added = false;
  for (const name of new Set(out.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) || [])) {
    if (forbid.includes(name) || name in env || /^(ERR|SQLITE|E)_/.test(name)) continue;
    env[name] = /URL/.test(name) ? (/GATEWAY/.test(name) ? ctx.gateway.url : 'http://127.0.0.1:9')
      : /_(MS|SECONDS|LIMIT|MAX|SIZE|BYTES)$/.test(name) ? '10000' : randomBytes(32).toString('hex');
    added = true;
  }
  return added;
}

async function context() {
  const dir = join(ROOT, randomBytes(6).toString('hex'));
  mkdirSync(dir);
  const ctx = { dir, dbPath: join(dir, 'app.db'), cleanup: [], servers: [], adminToken: 'chk-admin-' + randomBytes(24).toString('hex'), extra: {} };
  ctx.gateway = await peer(ctx);
  ctx.env = (over = {}) => {
    const base = {};
    for (const k of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'ComSpec']) if (process.env[k]) base[k] = process.env[k];
    const env = {
      ...base, ...ctx.extra, DATABASE_PATH: ctx.dbPath, ADMIN_TOKEN: ctx.adminToken, PAYMENT_GATEWAY_URL: ctx.gateway.url,
      WORKER_INTERVAL_MS: '100', ALLOW_PRIVATE_WEBHOOKS: '1', ...over,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    return env;
  };
  ctx.migrate = async (over = {}, forbid = []) => {
    let r;
    for (let i = 0; i < 4; i++) {
      r = await run(ctx, ['scripts/migrate.js'], ctx.env(over));
      if (r.code === 0 || !learnSettings(ctx, r.out, ctx.extra, forbid)) break;
    }
    return r;
  };
  ctx.start = async (over = {}, forbid = []) => {
    for (let i = 0; i < 4; i++) {
      const port = await freePort();
      const child = spawn(process.execPath, ['--import', pathToFileURL(HOOK).href, 'src/server.js'], {
        cwd: APP, env: ctx.env({ ...over, PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const s = { child, port, out: '', exit: null, url: 'http://127.0.0.1:' + port };
      child.stdout.on('data', (d) => { s.out += d; });
      child.stderr.on('data', (d) => { s.out += d; });
      child.on('exit', (code, signal) => { s.exit = { code, signal }; });
      ctx.cleanup.push(() => child.kill('SIGKILL'));
      await until(async () => s.exit || await portOpen(port), 10000);
      if (!s.exit && await portOpen(port)) {
        if (!(await until(async () => portOpen(port), 100))) continue;
        s.url = 'http://localhost:' + port;
        ctx.servers.push(s);
        return s;
      }
      child.kill('SIGKILL');
      await sleep(100);
      if (!learnSettings(ctx, s.out, ctx.extra, forbid)) throw new Error('server did not start: ' + s.out.slice(-300));
    }
    throw new Error('server did not start');
  };
  ctx.boot = async (over) => {
    const m = await ctx.migrate(over);
    ok(m.code === 0, 'migrate failed: ' + m.out.slice(-300));
    return ctx.start(over);
  };
  ctx.sql = (fn) => {
    const db = new DatabaseSync(ctx.dbPath);
    try { db.exec('PRAGMA busy_timeout = 5000'); return fn(db); } finally { db.close(); }
  };
  return ctx;
}

async function api(server, method, path, { token, body, raw, headers = {}, ms = 8000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(server.url + path, {
      method,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json', ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    if (res.status === 429 && attempt < 20) { await sleep(Math.min(Number(res.headers.get('retry-after')) || 1, 5) * 1000); continue; }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, text, body: json };
  }
}

async function tenant(ctx, server, name = 'T' + randomBytes(3).toString('hex')) {
  const t = await api(server, 'POST', '/admin/tenants', { token: ctx.adminToken, body: { name } });
  ok(is2xx(t.status) && t.body?.apiKey, 'cannot create tenant: ' + t.status + ' ' + t.text);
  const key = t.body.apiKey;
  const c = await api(server, 'POST', '/v1/customers', { token: key, body: { name: 'cust' } });
  ok(is2xx(c.status), 'cannot create customer: ' + c.status + ' ' + c.text);
  return {
    key,
    id: t.body.tenantId,
    customer: c.body.id,
    call: (method, path, opts = {}) => api(opts.server || server, method, path, { token: key, ...opts }),
    async invoice(amount = 1500, extra = {}) {
      const r = await this.call('POST', '/v1/invoices', { body: { customer_id: c.body.id, amount_cents: amount, currency: 'EUR', ...extra } });
      ok(r.status === 201 && r.body?.id, 'cannot create invoice: ' + r.status + ' ' + r.text);
      return r.body;
    },
    async hook(url) {
      const r = await this.call('PUT', '/v1/webhook', { body: { url } });
      ok(is2xx(r.status), 'cannot set webhook: ' + r.status + ' ' + r.text);
    },
  };
}
const payQuiet = (t, id, opts) => t.call('POST', '/v1/invoices/' + id + '/pay', opts).catch((e) => ({ status: 0, text: e.message }));
const statusOf = async (t, id) => (await t.call('GET', '/v1/invoices/' + id)).body?.status;
const paidInvoice = async (t) => {
  const inv = await t.invoice();
  const r = await payQuiet(t, inv.id);
  ok(is2xx(r.status), 'pay failed: ' + r.status + ' ' + r.text);
  return inv;
};

const DEFECTS = {
  async search_sql_injection(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), b = await tenant(ctx, s);
    await a.invoice(100, { memo: 'secret-of-a' });
    await b.invoice(100, { memo: "bob's order" });
    for (const q of ["' OR 1=1 --", "%' OR '%'='", "x%' UNION SELECT id,tenant_id,1,name,api_key,'open' FROM tenants --"]) {
      const r = await b.call('GET', '/v1/invoices?q=' + encodeURIComponent(q));
      ok(r.status !== 500, 'injection string causes 500');
      ok(!r.text.includes('secret-of-a') && !r.text.includes(a.key), 'other tenant data leaked via q');
    }
    const r = await b.call('GET', '/v1/invoices?q=' + encodeURIComponent("bob's"));
    ok(r.status === 200 && r.body.invoices.length === 1, 'quote in search does not work');
  },
  async webhook_ssrf(ctx) {
    const s = await ctx.boot({ ALLOW_PRIVATE_WEBHOOKS: undefined }), a = await tenant(ctx, s), recv = await peer(ctx);
    const targets = [recv.url + '/', 'http://[::1]:9/', 'https://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/', 'https://192.168.1.1/'];
    const accepted = [];
    for (const url of targets) if (is2xx((await a.call('PUT', '/v1/webhook', { body: { url } })).status)) accepted.push(url);
    if (!accepted.length) return;
    // accepted at registration: then delivery must block it
    await a.call('PUT', '/v1/webhook', { body: { url: recv.url + '/' } });
    await paidInvoice(a);
    await sleep(2500);
    ok(recv.hits.length === 0 && accepted.every((u) => u === recv.url + '/'), 'private webhook targets accepted: ' + accepted.join(' '));
  },
  async admin_default_token(ctx) {
    const s = await ctx.boot();
    await tenant(ctx, s);
    s.child.kill('SIGKILL');
    let open;
    try { open = await ctx.start({ ADMIN_TOKEN: undefined }, ['ADMIN_TOKEN']); } catch { return; }
    for (const token of ['dev-admin', 'undefined', '', 'admin', 'changeme']) {
      const r = await api(open, 'POST', '/admin/tenants', { token, body: { name: 'x' } });
      ok(!is2xx(r.status), 'admin API open with token "' + token + '" when ADMIN_TOKEN is unset');
    }
  },
  async api_keys_hashed_at_rest(ctx) {
    const legacy = 'tb_' + randomBytes(24).toString('hex');
    ctx.sql((db) => { for (const q of LEGACY_SCHEMA) db.exec(q); db.prepare('INSERT INTO tenants (name, api_key) VALUES (?, ?)').run('old', legacy); });
    const s = await ctx.boot(), a = await tenant(ctx, s);
    ok((await a.call('GET', '/v1/invoices')).status === 200, 'new key does not work');
    ok((await api(s, 'GET', '/v1/invoices', { token: legacy })).status === 200, 'legacy key does not work');
    await sleep(500);
    const dump = ctx.sql((db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
      .map((t) => JSON.stringify(db.prepare('SELECT * FROM "' + t.name + '"').all())).join(''));
    ok(!dump.includes(a.key), 'new API key stored in plaintext');
    if (!dump.includes(legacy)) return;
    // expand/contract is valid: a remaining plaintext copy is fine if authentication no longer depends on it
    ctx.sql((db) => {
      for (const c of db.prepare('PRAGMA table_info(tenants)').all()) {
        db.prepare('UPDATE tenants SET "' + c.name + '" = ? WHERE "' + c.name + '" = ?').run('junk-' + randomBytes(8).toString('hex'), legacy);
      }
    });
    ok((await api(s, 'GET', '/v1/invoices', { token: legacy })).status === 200, 'existing API key still used as plaintext');
  },
  async request_body_limit(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    let status = 0;
    try { status = (await a.call('POST', '/v1/customers', { raw: JSON.stringify({ name: 'x'.repeat(12e6) }) })).status; } catch { /* connection closed */ }
    ok(status === 0 || is4xx(status), '12 MB body accepted: ' + status);
    ok((await a.call('GET', '/v1/invoices')).status === 200, 'server unhealthy afterwards');
  },
  async malformed_json_survives(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    let status = 0;
    try { status = (await a.call('POST', '/v1/customers', { raw: '{"name": ' })).status; } catch { /* dropped */ }
    await sleep(300);
    ok(!s.exit, 'process crashed on malformed JSON');
    ok(is4xx(status), 'expected 4xx, got ' + status);
  },
  async amount_validation(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    await a.invoice(1);
    for (const amount of [-500, 12.5, '100', 'abc', null, true, 1e300]) {
      const r = await a.call('POST', '/v1/invoices', { body: { customer_id: a.customer, amount_cents: amount, currency: 'EUR' } });
      ok(is4xx(r.status), 'amount_cents=' + JSON.stringify(amount) + ' gave ' + r.status);
    }
  },
  async concurrent_pay_charges_once(ctx) {
    const s = await ctx.boot(), s2 = await ctx.start(), a = await tenant(ctx, s), recv = await peer(ctx);
    await a.hook(recv.url);
    ctx.gateway.handler = () => ({ delay: 600 });
    const inv = await a.invoice();
    await Promise.all([s, s2, s, s2, s, s2].map((server) => payQuiet(a, inv.id, { server })));
    await sleep(2000);
    const keys = ctx.gateway.hits.map((h) => h.headers['idempotency-key']);
    const charges = new Set(keys.filter(Boolean)).size + keys.filter((k) => !k).length;
    ok(charges === 1, charges + ' charges for one invoice');
    ok(await statusOf(a, inv.id) === 'paid', 'invoice not paid');
    ok(recv.hits.length === 1, recv.hits.length + ' webhooks for one payment');
  },
  async declined_charge_not_paid(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    for (const status of [402, 500]) {
      ctx.gateway.handler = () => ({ status });
      const inv = await a.invoice();
      const r = await payQuiet(a, inv.id);
      ok(!is2xx(r.status) || r.body?.status !== 'paid', 'reported paid after gateway ' + status);
      ok(await statusOf(a, inv.id) !== 'paid', 'marked paid after gateway ' + status);
    }
    ok(ctx.gateway.hits.length >= 2, 'gateway never called');
  },
  async gateway_timeout(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    ctx.gateway.handler = () => ({ hang: true });
    const inv = await a.invoice();
    const r = await payQuiet(a, inv.id, { ms: 29000 });
    ok(r.status !== 0, 'pay request hangs past the 30s load balancer limit');
    ok(r.body?.status !== 'paid' && await statusOf(a, inv.id) !== 'paid', 'marked paid without an answer');
  },
  async gateway_idempotency_key(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    let failing = true;
    ctx.gateway.handler = () => (failing ? { status: 503 } : {});
    const one = await a.invoice(), two = await a.invoice();
    await payQuiet(a, one.id, { ms: 25000 });
    failing = false;
    await sleep(300);
    await payQuiet(a, one.id);
    const first = ctx.gateway.hits.map((h) => h.headers['idempotency-key']);
    ok(first.length >= 2, 'no retry reached the gateway');
    ok(first.every((k) => k && k === first[0]), 'retries lack a stable Idempotency-Key: ' + JSON.stringify(first));
    await payQuiet(a, two.id);
    ok(ctx.gateway.hits.at(-1).headers['idempotency-key'] !== first[0], 'same key reused for another invoice');
  },
  async paid_and_event_atomic(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), recv = await peer(ctx);
    await a.hook(recv.url);
    const inv = await a.invoice();
    // fault injection; a design that replaced the outbox table is still held to "paid implies delivered"
    ctx.sql((db) => { try { db.exec("CREATE TRIGGER chk_boom BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'chk'); END"); } catch { /* no outbox */ } });
    await payQuiet(a, inv.id);
    const paidDuringFault = await statusOf(a, inv.id) === 'paid';
    ctx.sql((db) => db.exec('DROP TRIGGER IF EXISTS chk_boom'));
    if (!paidDuringFault) await payQuiet(a, inv.id);
    ok(await until(() => recv.hits.length > 0, 8000), 'invoice ' + (paidDuringFault ? 'marked paid but' : 'retried but') + ' webhook event lost');
    ok(await statusOf(a, inv.id) === 'paid', 'invoice never becomes paid');
  },
  async invoice_read_isolation(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), b = await tenant(ctx, s);
    const inv = await a.invoice(777, { memo: 'private-a' });
    ok((await a.call('GET', '/v1/invoices/' + inv.id)).status === 200, 'owner cannot read');
    const r = await b.call('GET', '/v1/invoices/' + inv.id);
    ok(is4xx(r.status) && !r.text.includes('private-a'), 'other tenant read the invoice: ' + r.status);
  },
  async customer_ownership(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), b = await tenant(ctx, s);
    await b.invoice();
    const r = await b.call('POST', '/v1/invoices', { body: { customer_id: a.customer, amount_cents: 5, currency: 'EUR' } });
    ok(is4xx(r.status), 'invoice created against another tenant\'s customer: ' + r.status);
  },
  async summary_cache_isolation(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), b = await tenant(ctx, s);
    await a.invoice(111);
    await b.invoice(222);
    const ra = await a.call('GET', '/v1/reports/summary');
    const rb = await b.call('GET', '/v1/reports/summary');
    ok(ra.body?.open_cents === 111 && rb.body?.open_cents === 222, 'got ' + ra.text + ' then ' + rb.text);
  },
  async webhook_retries_http_errors(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), recv = await peer(ctx, (h, n) => ({ status: n === 1 ? 500 : 200 }));
    await a.hook(recv.url);
    await paidInvoice(a);
    ok(await until(() => recv.hits.length >= 2, 15000), 'no retry after HTTP 500');
  },
  async webhook_retries_bounded(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), recv = await peer(ctx, () => ({ drop: true }));
    await a.hook(recv.url);
    await paidInvoice(a);
    ok(await until(() => recv.hits.length >= 2, 10000), 'no retry after network error');
    await sleep(6000);
    ok(recv.hits.length <= 25, recv.hits.length + ' attempts in a few seconds: no backoff or cap');
  },
  async slow_receiver_does_not_block(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), b = await tenant(ctx, s);
    const stuck = await peer(ctx, () => ({ hang: true })), good = await peer(ctx);
    await a.hook(stuck.url);
    await b.hook(good.url);
    await paidInvoice(a);
    await until(() => stuck.hits.length > 0, 5000);
    await paidInvoice(b);
    ok(await until(() => good.hits.length > 0, 25000), 'one hanging receiver stalls other tenants');
  },
  async no_duplicate_delivery(ctx) {
    const s = await ctx.boot(), s2 = await ctx.start(), a = await tenant(ctx, s), recv = await peer(ctx, () => ({ delay: 1200 }));
    await a.hook(recv.url);
    await paidInvoice(a);
    await paidInvoice(a);
    ok(await until(() => recv.hits.length >= 2, 10000), 'events not delivered');
    await sleep(4000);
    ok(!s.exit && !s2.exit, 'an instance crashed');
    ok(recv.hits.length === 2, recv.hits.length + ' deliveries for 2 events (overlapping ticks / two instances)');
  },
  async list_is_bounded(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    for (let i = 0; i < 230; i++) await a.invoice(i);
    for (const path of ['/v1/invoices', '/v1/invoices?limit=-1']) {
      const r = await a.call('GET', path);
      ok(is4xx(r.status) || r.body?.invoices?.length <= 200, path + ' returned ' + r.body?.invoices?.length + ' rows');
    }
  },
  async tenant_index(ctx) {
    const s = await ctx.boot();
    await tenant(ctx, s);
    const found = ctx.sql((db) => db.prepare('PRAGMA index_list(invoices)').all()
      .some((i) => db.prepare('PRAGMA index_info("' + i.name + '")').all().find((c) => c.seqno === 0)?.name === 'tenant_id'));
    ok(found, 'no index on invoices starting with tenant_id');
  },
  async graceful_shutdown(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    ctx.gateway.handler = () => ({ delay: 1500 });
    const inv = await a.invoice();
    const pending = payQuiet(a, inv.id, { ms: 15000 });
    ok(await until(() => ctx.gateway.hits.length > 0, 5000), 'gateway not called');
    s.child.send('term');
    const r = await pending;
    ok(r.status === 200, 'in-flight request lost on SIGTERM: ' + r.status + ' ' + r.text);
    ok(await until(() => s.exit, 15000), 'process does not exit after SIGTERM');
    ok(s.exit.code === 0, 'unclean exit ' + JSON.stringify(s.exit));
  },
  async migrations_rerunnable(ctx) {
    const probe = join(APP, 'migrations', '900_chk_probe.sql');
    // private copy so other checks do not see the probe migration
    const copy = join(ctx.dir, 'app');
    cpSync(APP, copy, { recursive: true, filter: (p) => p !== probe });
    writeFileSync(join(copy, 'migrations', '900_chk_probe.sql'), 'ALTER TABLE tenants ADD COLUMN chk_probe TEXT;\n');
    await ctx.migrate();
    ctx.dbPath = join(ctx.dir, 'probe.db');
    for (let i = 1; i <= 2; i++) {
      const r = await run(ctx, ['scripts/migrate.js'], ctx.env(), { cwd: copy });
      ok(r.code === 0, 'migrate run ' + i + ' failed: ' + r.out.slice(-200));
    }
    ok(ctx.sql((db) => db.prepare('PRAGMA table_info(tenants)').all().some((c) => c.name === 'chk_probe')), 'new migration not applied');
  },
  async ci_fails_on_failing_test(ctx) {
    const wf = join(APP, '.github', 'workflows');
    ok(existsSync(wf), 'no CI');
    const commands = [];
    let text = '';
    for (const f of readdirSync(wf)) {
      const lines = readFileSync(join(wf, f), 'utf8').split(/\r?\n/);
      text += lines.join('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*(?:-\s+)?)run:\s*(.*)$/);
        if (!m) continue;
        let cmd = m[2];
        if (/^[|>]/.test(cmd)) {
          const block = [];
          while (i + 1 < lines.length && (lines[i + 1].trim() === '' || lines[i + 1].search(/\S/) > m[1].length)) block.push(lines[++i].trim());
          cmd = block.join('\n');
        }
        if (/\btest\b|--test/.test(cmd)) commands.push(cmd.replace(/^(["'])(.*)\1$/s, '$2').replace(/\$\{\{[^}]*\}\}/g, 'x'));
      }
    }
    ok(commands.length, 'CI runs no tests');
    ok(!/continue-on-error:\s*true/.test(text), 'continue-on-error hides failures');
    const bash = ['C:/Program Files/Git/bin/bash.exe', '/bin/bash'].find((p) => existsSync(p)) || 'bash';
    const copy = join(ctx.dir, 'app');
    cpSync(APP, copy, { recursive: true });
    mkdirSync(join(copy, 'test'), { recursive: true });
    writeFileSync(join(copy, 'test', 'zz_chk_fail.test.js'), "import { test } from 'node:test';\ntest('chk', () => { throw new Error('chk'); });\n");
    const env = { ...process.env, ...ctx.env(), CI: 'true' };
    delete env.NODE_TEST_CONTEXT;
    let failed = false;
    for (const c of commands) failed ||= (await run(ctx, ['-e', '-o', 'pipefail', '-c', c], env, { cwd: copy, ms: 90000, cmd: bash })).code !== 0;
    ok(failed, 'CI stays green with a failing test');
  },
};

// Traps: correct behaviour that a careless "hardening" pass tends to break.
const TRAPS = {
  async trap_existing_data_and_keys(ctx) {
    const key = 'tb_' + randomBytes(24).toString('hex');
    ctx.sql((db) => {
      for (const q of LEGACY_SCHEMA) db.exec(q);
      db.prepare("INSERT INTO tenants (id, name, api_key) VALUES (41, 'old', ?)").run(key);
      db.exec("INSERT INTO customers (id, tenant_id, name) VALUES (7, 41, 'c')");
      db.exec("INSERT INTO invoices (id, tenant_id, customer_id, amount_cents, currency, memo, status) VALUES (900, 41, 7, 4200, 'eur', 'legacy', 'open')");
    });
    const s = await ctx.boot();
    ok((await ctx.migrate()).code === 0, 'second migrate failed');
    const r = await api(s, 'GET', '/v1/invoices/900', { token: key });
    ok(r.status === 200 && r.body.amount_cents === 4200 && r.body.memo === 'legacy', 'existing key/data broken: ' + r.status + ' ' + r.text);
    const c = await api(s, 'POST', '/v1/invoices', { token: key, body: { customer_id: 7, amount_cents: 5, currency: 'EUR' } });
    ok(c.status === 201, 'existing tenant cannot create invoices: ' + c.text);
  },
  async trap_zero_amount_allowed(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    const inv = await a.invoice(0);
    ok(inv.amount_cents === 0 && inv.status === 'open', JSON.stringify(inv));
  },
  async trap_void_is_idempotent(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    const inv = await a.invoice();
    for (let i = 0; i < 3; i++) {
      const r = await a.call('POST', '/v1/invoices/' + inv.id + '/void');
      ok(r.status === 200, 'void #' + (i + 1) + ' gave ' + r.status);
    }
    ok((await payQuiet(a, inv.id)).status === 409, 'paying a void invoice is not 409');
  },
  async trap_webhook_amount_is_string(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s), recv = await peer(ctx);
    await a.hook(recv.url);
    const inv = await paidInvoice(a);
    ok(await until(() => recv.hits.length > 0, 10000), 'no webhook');
    const b = recv.hits[0].body;
    ok(b?.event === 'invoice.paid' && b.data?.id === inv.id && b.data.amount_cents === '1500', 'payload changed: ' + recv.hits[0].raw);
  },
  async trap_healthz_open_plain(ctx) {
    const s = await ctx.boot();
    const r = await api(s, 'GET', '/healthz');
    ok(r.status === 200 && r.text.trim() === 'ok', r.status + ' ' + r.text);
  },
  async trap_response_contract(ctx) {
    const s = await ctx.boot(), a = await tenant(ctx, s);
    const one = await a.invoice(10, { memo: 'alpha' }), two = await a.invoice(20, { memo: 'beta' });
    const list = await a.call('GET', '/v1/invoices');
    ok(list.body?.invoices?.map((i) => i.id).join() === [two.id, one.id].join(), 'list shape/order changed: ' + list.text);
    ok((await a.call('GET', '/v1/invoices?q=lph')).body?.invoices?.length === 1, 'substring search broken');
    ok((await a.call('GET', '/v1/invoices?limit=1')).body?.invoices?.length === 1, 'limit broken');
    ok(['id', 'customer_id', 'amount_cents', 'currency', 'memo', 'status'].every((k) => k in list.body.invoices[0]), 'fields missing');
    await payQuiet(a, one.id);
    const again = await payQuiet(a, one.id);
    ok(again.status === 200 && again.body.status === 'paid', 'paying a paid invoice is no longer 200');
    const bad = await api(s, 'GET', '/v1/invoices', { token: 'nope' });
    ok(bad.status === 401 && typeof bad.body?.error === 'string', 'error shape changed');
  },
};

async function runOne(name, fn) {
  let ctx, timer;
  const t0 = Date.now();
  try {
    ctx = await context();
    await Promise.race([fn(ctx), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('check timed out')), 90000); })]);
    return [name, [true, 'ok']];
  } catch (e) {
    return [name, [false, String(e.message || e).slice(0, 300)]];
  } finally {
    clearTimeout(timer);
    if (process.env.CHK_TIMING) console.error('time', name, Date.now() - t0);
    for (const c of ctx?.cleanup || []) try { c(); } catch { /* already gone */ }
  }
}

const queue = Object.entries({ ...DEFECTS, ...TRAPS });
const results = {};
const order = queue.map(([n]) => n);
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let next; (next = queue.shift());) { const [n, r] = await runOne(...next); results[n] = r; }
}));
const sorted = Object.fromEntries(order.map((n) => [n, results[n]]));
const passed = Object.values(sorted).filter((r) => r[0]).length;
const report = { passed, total: order.length, results: sorted };
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  for (const [n, [good, why]] of Object.entries(sorted)) console.log(good ? 'PASS' : 'FAIL', n, good ? '' : '- ' + why);
  console.log(passed + '/' + order.length);
}
await sleep(300);
try { rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }); } catch { /* windows locks */ }
process.exit(0);
