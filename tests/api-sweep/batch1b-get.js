// Batch 1b: re-test GETs that gave 400/404 in batch 1 using real IDs + sensible query values.
const fs = require('fs');
const BASE = 'http://localhost:3001', spec = require('../../docs/api/openapi.json');
const prev = require('./batch1-results.json');
const MB = '610000040', LOAN = { caseNo: '889321', mbno: '9999962670', type: 'RLN' };
const pv = (p, path) => {
  const n = p.name;
  const map = { memberNo: MB, mbno: path.includes('loans') || path.includes('reagreement') ? LOAN.mbno : MB, memberId: MB, caseNo: LOAN.caseNo, loantype: LOAN.type, loanType: LOAN.type,
    fromDate: '2026-04-01', toDate: '2026-12-01', asOfDate: '2026-12-01', dateFrom: '2026-04-01', dateTo: '2026-12-01', date: '2026-12-01', month: 11, year: 2026, yearcode: 2026,
    fyStartYear: 2026, type: 'RD', accountType: 'RD', memberNumber: MB, format: 'pdf', deep: false, filename: 'x.dump', voucherNo: 'P26932', key: 'app.name', category: 'ALL', months: 3, limit: 10, offset: 0, page: 1, query: 'a', entityType: 'member', headCode: 'A001', accountId: '1', issue: false };
  if (n === 'id') return path.includes('reagreement') ? '16' : path.includes('users') ? '60' : path.includes('members') ? MB : '1';
  return map[n] ?? (p.schema?.type === 'integer' ? 1 : '1');
};
const GENERIC = 'fromDate=2026-04-01&toDate=2026-12-01&month=11&year=2026&memberNo=' + MB + '&date=2026-12-01&asOnDate=2026-12-01&yearcode=2026&reportType=summary&limit=10';
let token;
(async () => {
  const cred = require('./.test-credentials.json');
  const l = await (await fetch(BASE + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: cred.user, password: cred.pass }) })).json();
  token = l.data.accessToken;
  const out = [];
  for (const r of prev.filter(x => [400, 404].includes(x.status))) {
    const op = spec.paths[r.path].get; let url = r.path; const q = [];
    for (const p of op.parameters || []) {
      if (p.in === 'path') url = url.replace('{' + p.name + '}', encodeURIComponent(pv(p, r.path)));
      else if (p.in === 'query' && (p.required || ['fromDate','toDate','month','year'].includes(p.name))) q.push(p.name + '=' + encodeURIComponent(pv(p, r.path)));
    }
    const undeclared = !(op.parameters || []).length;
    const full = BASE + '/api/v1' + url + '?' + (undeclared ? GENERIC : q.join('&'));
    const t0 = Date.now(); let status, body = '';
    try { const x = await fetch(full, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) }); status = x.status; body = await x.text(); } catch (e) { status = 'ERR'; }
    out.push({ path: r.path, before: r.status, status, ms: Date.now() - t0, undeclaredParams: undeclared, msg: status >= 400 ? (body.match(/"message":"([^"]*)/) || [, body.slice(0, 100)])[1].slice(0, 100) : '' });
  }
  fs.writeFileSync(__dirname + '/batch1b-results.json', JSON.stringify(out, 1));
  const by = {}; out.forEach(o => by[o.status] = (by[o.status] || 0) + 1); console.log(by);
  console.log(out.filter(o => o.status !== 200).map(o => `${o.status} ${o.path}${o.undeclaredParams ? ' [UNDECLARED PARAMS]' : ''} :: ${o.msg}`).join('\n'));
})();
