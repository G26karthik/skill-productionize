export async function deliverPending(db) {
  const rows = db.prepare(`
    SELECT o.id, o.payload, t.webhook_url
    FROM outbox o JOIN tenants t ON t.id = o.tenant_id
    WHERE o.delivered_at IS NULL AND t.webhook_url IS NOT NULL
    ORDER BY o.id`).all();

  for (const row of rows) {
    try {
      await fetch(row.webhook_url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: row.payload,
        redirect: 'manual',
      });
      db.prepare("UPDATE outbox SET delivered_at = datetime('now') WHERE id = ?").run(row.id);
    } catch (err) {
      console.warn('webhook delivery failed', row.id, err.message);
      db.prepare('UPDATE outbox SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    }
  }
}

export function startWorker(db, intervalMs) {
  return setInterval(() => {
    deliverPending(db).catch((err) => console.error('worker', err));
  }, intervalMs);
}
