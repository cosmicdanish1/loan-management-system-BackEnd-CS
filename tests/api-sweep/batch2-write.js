// Batch 2: every non-GET endpoint, three probes (risky ones excluded and listed):
//  A) no token  -> expect 401      B) low-rights token (Danish) -> expect 403/400, never 2xx/5xx
//  C) admin token + empty body {} -> expect 400/404/422, never 5xx
const fs = require('fs'), spec = require('../../docs/api/openapi.json');
const BASE = 'http://localhost:3001';
const RISKY = /logout|day-end|backup|restore|system-update|data-correction|reset|financial-year|year-end|close|import|apply|auth\/login|auth\/refresh|passbook-reset|transfer-entries|2fa/i;
const cred = require('./.test-credentials.json');
async function login(u, p) { const j = await (await fetch(BASE + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })).json(); return j.data.accessToken; }
const fill = p => p.replace(/\{[^}]+\}/g, '1');
async function call(m, p, tok) {
  const t0 = Date.now(); let status, body = '';
  try { const r = await fetch(BASE + '/api/v1' + fill(p), { method: m.toUpperCase(), headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: m === 'delete' ? undefined : '{}', signal: AbortSignal.timeout(30000) }); status = r.status; body = await r.text(); } catch (e) { status = 'ERR'; }
  return { status, ms: Date.now() - t0, msg: status >= 400 || status === 'ERR' ? (body.match(/"message":"([^"]*)/) || [, ''])[1].slice(0, 90) : '' };
}
(async () => {
  const admin = await login(cred.user, cred.pass), low = await login('Danish', process.env.LOW_PASS);
  const out = [], skipped = [];
  for (const [p, o] of Object.entries(spec.paths)) for (const m of ['post', 'put', 'patch', 'delete']) {
    if (!o[m]) continue;
    if (RISKY.test(p)) { skipped.push(m + ' ' + p); continue; }
    const a = await call(m, p, null), b = await call(m, p, low), c = await call(m, p, admin);
    out.push({ m, p, tag: (o[m].tags || [])[0], documentedBody: !!o[m].requestBody, noToken: a.status, low: b.status, admin: c.status, adminMs: c.ms, adminMsg: c.msg, lowMs: b.ms });
  }
  fs.writeFileSync(__dirname + '/batch2-results.json', JSON.stringify({ out, skipped }, null, 1));
  const cnt = k => out.reduce((r, x) => (r[x[k]] = (r[x[k]] || 0) + 1, r), {});
  console.log('tested', out.length, 'skipped(risky)', skipped.length);
  console.log('A noToken', cnt('noToken')); console.log('B low', cnt('low')); console.log('C admin', cnt('admin'));
})();
