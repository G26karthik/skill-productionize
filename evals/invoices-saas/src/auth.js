import { HttpError } from './http.js';

export function bearer(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

export function requireTenant(db, req) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE api_key = ?').get(bearer(req));
  if (!tenant) throw new HttpError(401, 'invalid api key');
  return tenant;
}
