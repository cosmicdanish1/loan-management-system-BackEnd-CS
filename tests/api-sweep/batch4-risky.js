// Batch 4: the 71 endpoints skipped in batch 2. A) no token, B) low-rights Danish, C) admin with {} (not for HOLD).
const fs = require('fs'), spec = require('../../docs/api/openapi.json');
const BASE = 'http://localhost:3001';
const cred = require('./.test-credentials.json');
const SKIP_ALL = /^\/(auth|mobile\/auth)\//;                       // login/refresh/logout/2fa self-service: covered by tests/qa/02-auth
const HOLD = /backup\/restore|system-update|close-year|close-all|\/financial-year\/\{|day-end\/initiate|day-end\/initialize|working-date|2fa\/admin|mobile\/members\/\{mbno\}\/reset-mpin|backup\/\{filename\}/;
const {skipped} = require('./batch2-results.json');
async function login(u, p) { const j = await (await fetch(BASE + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })).json(); return j.data.accessToken; }
const fill = p => p.replace('{filename}', 'nope.sql.gz').replace(/\{[^}]+\}/g, '1');
async function call(m, p, tok) {
  const t0 = Date.now(); let status, body = '';
  try { const r = await fetch(BASE + '/api/v1' + fill(p), { method: m.toUpperCase(), headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: m === 'delete' ? undefined : '{}', signal: AbortSignal.timeout(120000) }); status = r.status; body = await r.text(); } catch (e) { status = 'ERR'; }
  return { status, ms: Date.now() - t0, msg: (body.match(/"message":"([^"]*)/) || [, body.slice(0, 80)])[1].slice(0, 100) };
}
(async () => {
  const admin = await login(cred.user, cred.pass), low = await login('Danish', process.env.LOW_PASS);
  const out = [];
  for (const e of skipped) {
    const [m, p] = e.split(' ');
    if (SKIP_ALL.test(p)) { out.push({ m, p, note: 'covered elsewhere' }); continue; }
    const r = { m, p, hold: HOLD.test(p) };
    r.A = (await call(m, p, null)).status;
    if (!r.hold || /backup\/\{filename\}/.test(p) === false) r.B = (await call(m, p, low)).status; // low-rights probes are safe: expect 403
    if (!r.hold) { const c = await call(m, p, admin); r.C = c.status; r.cMs = c.ms; r.cMsg = c.msg; }
    out.push(r);
  }
  fs.writeFileSync(__dirname + '/batch4-results.json', JSON.stringify(out, null, 1));
  for (const r of out) console.log((r.m + ' ' + r.p).padEnd(62), 'A', r.A ?? '-', 'B', r.B ?? '-', 'C', r.hold ? 'HELD' : r.C ?? '-', r.cMs ? r.cMs + 'ms' : '', r.cMsg || r.note || '');
})();
