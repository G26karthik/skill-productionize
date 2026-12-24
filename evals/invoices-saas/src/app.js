import { createServer } from 'node:http';
import { openDb } from './db.js';
import { createRouter } from './http.js';
import { invoiceRoutes } from './routes/invoices.js';
import { reportRoutes } from './routes/reports.js';
import { tenantRoutes } from './routes/tenants.js';

export function createApp(config) {
  const db = openDb(config.databasePath);
  const health = ['GET', /^\/healthz$/, ({ res }) => res.end('ok')];
  const server = createServer(createRouter([
    health,
    ...tenantRoutes(db, config),
    ...invoiceRoutes(db, config),
    ...reportRoutes(db),
  ]));
  return { db, server };
}
