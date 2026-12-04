// Batch 1: calls every GET endpoint from docs/api/openapi.json, records status/time/size.
// Usage: API_USER=Danish API_PASS=... node tests/api-sweep/batch1-get.js [baseUrl]
const fs = require('fs'), path = require('path');
const BASE = process.argv[2] || 'http://localhost:3001';
const spec = require('../../docs/api/openapi.json');
const SKIP = /logout|download|restore|\/stream|export-all/i;
let token = '';
async function login() {
  const r = await fetch(BASE + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: process.env.API_USER, password: process.env.API_PASS }) });
  const j = await r.json(); token = j?.data?.accessToken; if (!token) throw new Error('login failed ' + JSON.stringify(j).slice(0, 200));
}
function sample(p) {
  const s = p.schema || {}, n = p.name.toLowerCase();
  if (/date|from|to$/.test(n) && s.type === 'string') return '2026-12-01';
  if (s.enum) return s.enum[0];
  if (s.type === 'integer' || s.type === 'number') return 1;
  if (s.type === 'boolean') return false;
  if (/year/.test(n)) return '2026-27';
  return '1';
}
(async () => {
  await login();
  const results = [];
  for (const [p, ops] of Object.entries(spec.paths)) {
    const op = ops.get; if (!op) continue;
    if (SKIP.test(p)) { results.push({ path: p, status: 'SKIPPED' }); continue; }
    let url = p, q = [];
    for (const prm of op.parameters || []) {
      const v = sample(prm);
      if (prm.in === 'path') url = url.replace('{' + prm.name + '}', encodeURIComponent(v));
      else if (prm.in === 'query' && prm.required) q.push(prm.name + '=' + encodeURIComponent(v));
    }
    const full = BASE + '/api/v1' + url + (q.length ? '?' + q.join('&') : '');
    const t0 = Date.now(); let status, size = 0, err = '', body = '';
    for (let a = 0; a < 2; a++) {
      try {
        const r = await fetch(full, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) });
        status = r.status; body = await r.text(); size = body.length;
        if (status === 401 && a === 0) { await login(); continue; }
      } catch (e) { status = 'ERR'; err = String(e.name || e); }
      break;
    }
    results.push({ path: p, tag: (op.tags || [])[0], status, ms: Date.now() - t0, size, err, msg: status >= 400 ? body.slice(0, 160) : '' });
  }
  const out = path.join(__dirname, 'batch1-results.json');
  fs.writeFileSync(out, JSON.stringify(results, null, 1));
  const by = {}; for (const r of results) by[r.status] = (by[r.status] || 0) + 1;
  console.log('total', results.length, by);
  console.log('slowest', results.filter(r => r.ms).sort((a, b) => b.ms - a.ms).slice(0, 15).map(r => r.ms + 'ms ' + r.path));
})();
