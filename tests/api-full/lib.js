// Shared helpers for the full API test run. Targets an isolated test server only.
const fs = require('fs');
const path = require('path');
const BASE = process.env.API_BASE || 'http://127.0.0.1:3011/api/v1';
if (!/(127\.0\.0\.1|localhost):3011/.test(BASE)) throw new Error('Refusing to run: not the isolated test server (:3011)');
const USERS = require('./test-users.json');
const RESULTS = path.join(__dirname, 'results');
fs.mkdirSync(RESULTS, { recursive: true });

async function req(method, url, { token, body, raw, headers = {}, timeout = 60000 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const t = Date.now();
  try {
    const r = await fetch(BASE + url, { method: method.toUpperCase(), headers: h, body: payload, signal: AbortSignal.timeout(timeout) });
    const buf = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || '';
    let data = null;
    if (type.includes('json')) { try { data = JSON.parse(buf.toString()); } catch { data = buf.toString().slice(0, 500); } }
    return { status: r.status, ms: Date.now() - t, type, size: buf.length, data };
  } catch (e) {
    return { status: 0, ms: Date.now() - t, error: e.message, data: null };
  }
}

const tokens = {};
async function login(key, fresh = false) {
  if (tokens[key] && !fresh) return tokens[key];
  const u = USERS[key];
  const r = await req('post', '/auth/login', { body: { username: u.username, password: u.password } });
  const d = r.data?.data || r.data;
  if (!d?.accessToken) throw new Error(`login failed for ${u.username}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  tokens[key] = d.accessToken;
  return d.accessToken;
}
const msg = (r) => { const m = r.data?.message ?? r.error ?? ''; return Array.isArray(m) ? m.join('; ') : String(m); };
module.exports = { req, login, msg, USERS, BASE, RESULTS };
