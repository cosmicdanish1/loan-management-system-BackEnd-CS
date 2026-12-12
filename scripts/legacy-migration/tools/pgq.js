'use strict';
// Read helper for the migration tools: one SQL statement against the target Postgres (connection from backend/.env).
// Usage: const q = require('./pgq'); const rows = await q('SELECT ...', [params]);
const path = require('node:path');
const BACKEND = process.env.BACKEND_DIR || path.resolve(__dirname, '..', '..', '..');
require(path.join(BACKEND, 'node_modules', 'dotenv')).config({ path: path.join(BACKEND, '.env') });
const { Client } = require(path.join(BACKEND, 'node_modules', 'pg'));
module.exports = async (sql, params) => {
  const c = new Client({ host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432), database: process.env.DB_DATABASE || 'EMP_Espat_Society', user: process.env.DB_USERNAME || 'postgres', password: process.env.DB_PASSWORD, connectionTimeoutMillis: 15000 });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
};
module.exports.BACKEND = BACKEND;
module.exports.REPORTS = path.join(BACKEND, 'scripts', 'legacy-migration', 'reports');
