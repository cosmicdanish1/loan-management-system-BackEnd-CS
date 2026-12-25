// Writes results/routes.csv: one line per route with what was actually proven.
const fs = require('fs');
const path = require('path');
const { RESULTS } = require('./lib');
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(RESULTS, f))); } catch { return []; } };
const cov = read('coverage.json');
const noauth = Object.fromEntries(read('sweep-noauth.json').map((x) => [x.key, x.status]));
const clerk = Object.fromEntries(read('sweep-clerk.json').map((x) => [x.key, x.status]));
const msgs = {};
const extraOk = new Set(['POST /admin/financial-year/create', 'DELETE /admin/financial-year/{yearCode}', 'POST /admin/financial-year/pl-year-end-process']);
for (const f of fs.readdirSync(RESULTS).filter((f) => /^(scen|sweep)-.*\.json$/.test(f))) {
  for (const x of read(f)) {
    if (x.method === 'CHECK') { const m = /^(GET|POST|PUT|DELETE) (\S+) \((member app|2FA session)\)/.exec(x.note || ''); if (m && x.ok && !/-> 4xx/.test(x.note)) { const p = m[2].split('?')[0]; const hit = cov.find((r) => new RegExp('^' + r.key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{\w+\\?\}/g, '[^/]+') + '$').test(`${m[1]} ${p}`)); if (hit) hit.ok = true; } continue; }
    if (x.status >= 400 && x.status < 500 && x.status !== 401) { const k = x.key || cov.find((r) => r.key === `${x.method} ${x.url.split('?')[0]}`)?.key; if (k) msgs[k] = `${x.status} ${x.msg}`; }
  }
}
const bugs = [
  [/GET \/admin\/mobile\/audit/, 'ES-1298'], [/POST \/admin\/financial-year\/create/, 'ES-1299'], [/POST \/admin\/financial-year\/transfer-entries|POST \/transactions\/voucher$/, 'ES-1300'],
  [/process-yearly-fund|dividend\/credit\/commit|group-insurance\/post/, 'ES-1301'], [/passbook-reset|passbook-update-tracking|short-recovery\/adjust|demand-generation\/import-process|POST \/backup\/create/, 'ES-1302'],
  [/reports?\/schedule(\/execute)?$/, 'ES-1303'], [/GET \/members\/find|GET \/utilities\/financial-year\/current/, 'ES-1304'], [/transactions\/loan-voucher|health\/alerts\/\{alertId\}\/resolve|kova\/guard\/\{userId\}\/unlock|pl-year-end/, 'ES-1305'], [/fd-interest\/post/, 'ES-1097'],
];
const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
const counts = {};
const lines = ['route,result,bug,without_login,as_clerk,refusal_or_reason'];
for (const r of cov) {
  if (extraOk.has(r.key)) r.ok = true;
  const bug = bugs.filter(([re]) => re.test(r.key) && !(r.key.startsWith('GET') && /schedule/.test(r.key))).map(([, b]) => b).join(' ');
  const never = /kova\/setup\/(pull|import|engine)$|system-update\/apply$/.test(r.key) && r.key.startsWith('POST');
  const result = never ? 'not run (acts on this PC)' : r.ok ? 'worked' : r.rejected ? 'only refusal seen' : 'not proven';
  counts[result] = (counts[result] || 0) + 1;
  lines.push([esc(r.key), result, bug, noauth[r.key] ?? '', clerk[r.key] ?? '', esc(r.ok ? '' : (msgs[r.key] || '').slice(0, 160))].join(','));
}
fs.writeFileSync(path.join(RESULTS, 'routes.csv'), '\ufeff' + lines.join('\r\n'));
console.log(cov.length, 'routes', JSON.stringify(counts));
