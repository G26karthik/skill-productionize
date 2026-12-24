import { readdirSync, readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';

const db = openDb(loadConfig().databasePath);
const dir = new URL('../migrations/', import.meta.url);

for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  db.exec(readFileSync(new URL(file, dir), 'utf8'));
  console.log('applied', file);
}
db.close();
