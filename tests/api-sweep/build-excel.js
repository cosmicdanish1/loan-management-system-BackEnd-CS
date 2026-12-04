// Builds docs/api-audit/API_Test_Report_2026-12-04.xlsx from openapi.json + sweep result files.
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const root = path.resolve(__dirname, '..', '..');
const r = (f) => require(path.join(__dirname, f));
const spec = require(path.join(root, 'docs', 'api', 'openapi.json'));
const b1 = r('batch1-results.json');
const b1low = r('batch1-results-danish.json');
const b1b = r('batch1b-results.json');
const b2 = r('batch2-results.json');
const b4 = r('batch4-results.json');
const b5 = r('batch5-results.json');

const key = (m, p) => `${m.toLowerCase()} ${p}`;
const g1 = new Map(b1.map((x) => [key('get', x.path), x]));
const g1low = new Map(b1low.map((x) => [key('get', x.path), x]));
const g1b = new Map(b1b.map((x) => [key('get', x.path), x]));
const w2 = new Map(b2.out.map((x) => [key(x.m, x.p), x]));
const w4 = new Map(b4.map((x) => [key(x.m, x.p), x]));
const p5 = new Map(b5.res.map((x) => [key('get', x.path), x]));
const load = new Map(b5.load.map((x) => [key('get', x.path), x]));

// Jira ticket map: endpoint key -> [tickets, note]
const J = {};
const add = (k, t, n) => { (J[k] = J[k] || { t: [], n: [] }); if (!J[k].t.includes(t)) J[k].t.push(t); if (n) J[k].n.push(n); };
add('get /utilities/search/global', 'ES-760', 'Always 400 "Database operation failed"');
add('get /utilities/search/transactions', 'ES-760', 'Always 400 "Database operation failed"');
for (const k of ['get /deposits/member/{memberNo}', 'get /members/{id}/signature', 'get /admin/members/{memberNo}']) add(k, 'ES-761', 'Says "Member not found" for an existing member');
add('post /transactions/reverse/{voucherNo}', 'ES-762', 'Reverses with an empty body, reason saved as NULL');
add('post /transactions/ledger-posting/post', 'ES-763', '201 with success=false on empty body');
add('post /deposits/calculate-interest', 'ES-763', '201 "completed" with no input');
for (const k of ['patch /admin/offices/{id}', 'patch /admin/wings/{id}', 'patch /admin/cast-categories/{id}', 'put /admin/config/system/{id}', 'delete /admin/cast-categories/{id}', 'delete /admin/config/system/{id}', 'delete /society-calendar/{id}']) add(k, 'ES-764', 'Empty update / bare-id delete accepted');
for (const k of ['post /notifications/trigger-emi-check', 'post /notifications/trigger-maturity-check', 'post /notifications/send-one/{id}', 'post /reports/schedule', 'post /reports/schedule/execute', 'post /utilities/health/alerts/{alertId}/resolve', 'post /loans/early-closure/quote/{caseNo}', 'post /loans/reagreement/quote']) add(k, 'ES-765', 'Open to a low-rights (level 9) user');
add('post /loans/loan-application', 'ES-768', 'Date not validated (2099 accepted)');
add('post /utilities/balance-transfer', 'ES-768', 'Invalid date accepted and posted');
add('post /admin/financial-year/pl-year-end-process', 'ES-771', 'Empty body CLOSES financial year');
add('post /admin/financial-year/transfer-entries', 'ES-771', 'Empty body archives with NULL yearcode');
add('post /utilities/financial-year/transfer-entries', 'ES-771', 'Empty body returns 500');
for (const k of ['post /admin/day-end/date-policy/lock', 'post /report-head-order/reset', 'put /admin/backup/schedule', 'post /admin/backup/schedule/run-now', 'post /backup/cleanup', 'post /backup/validate-destination', 'post /backup/create']) add(k, 'ES-772', 'Runs on an empty body');
for (const k of ['post /reports/passbook-reset', 'post /loans/reagreement/apply', 'post /transactions/demand-generation/import-preview', 'post /admin/mobile/members/{mbno}/reset-mpin']) add(k, 'ES-772', 'Low-rights user not stopped at authorization (no 403)');
for (const k of ['get /utilities/health/diagnostics', 'get /utilities/health/status', 'get /utilities/data-consistency/check', 'get /utilities/balance/member/{memberId}', 'get /utilities/balance/member/{memberId}/realtime', 'get /reports/member-loan-detail', 'get /dashboard-summary/cash-trend', 'get /print-voucher/journal/list/by-date', 'get /print-voucher/list/by-date', 'get /utilities/head-master', 'get /reports/passbook-printing', 'get /reports/surety-register']) add(k, 'ES-773', 'Slow (see response-time columns)');
add('post /admin/day-end/initiate', 'ES-774', 'Ignores processDate');
add('post /admin/financial-year/create', 'ES-775', '1-month year and one-year gap accepted');
add('post /rd/closing/{yearcode}/close-all', 'ES-775', 'Non-existent year returns 201, all members failed');
for (const k of ['get /admin/sb-accounts', 'get /admin/sb-accounts/next-number', 'get /admin/sb-accounts/{id}', 'get /utilities/search/sb-accounts', 'get /utilities/saving/account/{accountNo}', 'get /utilities/sb-accounts/holders']) add(k, 'ES-776', '403 for a full-rights admin (Saving Bank switched off?)');
for (const k of ['post /auth/2fa/admin/reset/{userid}', 'post /auth/2fa/admin/unlock/{userid}', 'post /auth/2fa/admin/reset-loan/{userid}']) add(k, 'ES-777', '2FA admin action needs no password / approver code');
for (const k of ['post /utilities/fd-interest/post', 'post /utilities/fd-receipt', 'post /utilities/fd-rd-sb/entry']) add(k, 'ES-478', 'HTTP 500 on empty body (FD on hold, Pending)');
add('post /loans/reagreement/quote', 'ES-778', 'Empty body returns 200 validation report');
add('get /utilities/search/transactions', 'ES-760');

const speed = (ms) => (ms == null ? '' : ms < 200 ? 'Fast (<200 ms)' : ms < 500 ? 'OK (200-500 ms)' : ms < 1000 ? 'Moderate (0.5-1 s)' : ms < 3000 ? 'Slow (1-3 s)' : 'Very slow (>3 s)');
const summ = (s) => (s || '').toString().replace(/\s+/g, ' ').trim();

const rows = [];
for (const [p, methods] of Object.entries(spec.paths)) {
  for (const [verb, op] of Object.entries(methods)) {
    if (!op || typeof op !== 'object' || !op.operationId) continue;
    const m = verb.toLowerCase();
    const k = key(m, p);
    const params = (op.parameters || []).map((x) => `${x.in}:${x.name}${x.required ? '*' : ''}`).join(', ');
    let bodyFields = '';
    const sch = op.requestBody?.content?.['application/json']?.schema;
    if (sch) {
      let s = sch;
      if (s.$ref) s = spec.components.schemas[s.$ref.split('/').pop()] || {};
      bodyFields = Object.keys(s.properties || {}).join(', ') || (sch.additionalProperties ? 'free-form object' : '');
    }
    const row = {
      Module: (op.tags || [''])[0], Method: m.toUpperCase(), Endpoint: '/api/v1' + p, Summary: summ(op.summary),
      'Auth needed': op.security?.length ? 'Bearer token' : 'Public',
      'Query/path params': params, 'Request body fields': bodyFields,
    };
    let status = '', http = '', httpLow = '', httpNo = '', ms = null, max = null, kind = '', note = '', batches = '';
    if (m === 'get') {
      const a = g1.get(k), l = g1low.get(k), b = g1b.get(k), pf = p5.get(k);
      batches = 'Batch 1 (GET sweep)';
      if (a) {
        http = a.status; httpLow = l ? l.status : '';
        if (b) { batches += ' + 1b (real ids)'; http = `${b.before} -> ${b.status}`; }
        const eff = b ? b.status : a.status;
        ms = pf ? pf.p50 : (b ? b.ms : a.ms); max = pf ? pf.max : null;
        if (eff === 200) status = 'Working';
        else if (eff === 401) status = 'Needs mobile login (not tested)';
        else if (eff === 403) status = 'Not working (403 for admin)';
        else if (eff === 400) status = 'Working - needs valid parameters';
        else if (eff === 404) status = 'Working - needs real data/ids';
        else status = 'Check';
        if (a.status === 400 && /Database/.test(a.msg || '')) status = 'Not working (400 DB error)';
        if (a.msg && eff !== 200) note = summ(a.msg).slice(0, 160);
      } else { status = 'Not tested'; }
      if (pf) batches += ' + 5 (5 timed runs)';
      kind = 'Smoke, auth (token / low-rights), validation, performance';
    } else {
      const a = w2.get(k), c = w4.get(k);
      if (a) {
        batches = 'Batch 2 (empty-body probes)';
        httpNo = a.noToken; httpLow = a.low; http = a.admin; ms = a.adminMs; note = summ(a.adminMsg).slice(0, 160);
        if (a.admin >= 500) status = 'Not working (HTTP 500)';
        else if (a.admin >= 200 && a.admin < 300) status = 'Working (ran on empty body)';
        else if (a.admin === 404) status = 'Working - needs real data/ids';
        else if (a.admin === 400) status = 'Working - validation checked';
        else if (a.admin === 403) status = 'Blocked (403) for admin';
        else status = 'Check';
      } else if (c && !c.note) {
        batches = 'Batch 4 (risky endpoints)';
        httpNo = c.A; httpLow = c.B;
        if (c.hold) { status = 'Held - not executed (destructive)'; http = ''; batches += ' + 4b (held, partial)'; }
        else { http = c.C; ms = c.cMs; note = summ(c.cMsg).slice(0, 160); status = c.C >= 500 ? 'Not working (HTTP 500)' : c.C >= 200 && c.C < 300 ? 'Working (ran on empty body)' : c.C === 403 ? 'Working - needs confirmation / re-auth' : c.C === 404 ? 'Working - needs real data/ids' : 'Working - validation checked'; }
      } else if (c && c.note) {
        batches = 'Batch 3 (happy-path suites, tests/qa)';
        status = 'Covered by happy-path suite'; note = 'Login / refresh / logout / 2FA self-service covered by tests/qa/02-auth';
      } else { status = 'Not tested'; }
      kind = 'Smoke, auth (no token / low-rights), validation (empty body), happy-path suites where available';
    }
    if (status === 'Check') { const h = Number(String(http).split(' ').pop()); if (h === 409) status = 'Working - business rule refused (409)'; else if (h === 410) status = 'Working - switched off by design (410)'; else if (h === 422) status = 'Working - validation (file required)'; else if (h === 401 && /mobile/.test(p)) status = 'Needs mobile login (not tested)'; else if (http === 'SKIPPED') status = 'Not tested (file download needs a real file name)'; }
    const j = J[k];
    if (j && /^Working/.test(status) && j.t.some((t) => t !== 'ES-773' && t !== 'ES-478')) status = status.startsWith('Working') && !status.includes('issue') ? status + ' - ISSUE FOUND' : status;
    const ld = load.get(k);
    Object.assign(row, {
      'Test status': status,
      'HTTP (admin)': http, 'HTTP (no token)': httpNo, 'HTTP (low-rights)': httpLow,
      'Response ms (median)': ms, 'Response ms (max)': max,
      'Speed rating': m === 'get' ? speed(ms) : (ms != null ? speed(ms) + ' (single empty-body sample)' : ''),
      'Load test (20 parallel x3) p50 ms': ld ? ld.load_p50 : '', 'Load p95 ms': ld ? ld.load_p95 : '', 'Load errors / 60': ld ? ld.errors : '',
      'Test types covered': kind, 'Batches': batches,
      'Jira ticket(s)': j ? j.t.join(', ') : '', 'Issue / behaviour': j ? j.n.join('; ') : '', 'Response note': note,
      'Date tested': '2026-12-04', 'Fix status': j ? 'In Progress (Jira)' : '', 'Retest result': '',
    });
    if (ld) row['Issue / behaviour'] = row['Issue / behaviour'];
    rows.push(row);
  }
}

rows.sort((a, b) => a.Module.localeCompare(b.Module) || a.Endpoint.localeCompare(b.Endpoint) || a.Method.localeCompare(b.Method));
rows.forEach((x, i) => (x['#'] = i + 1));
const cols = ['#', 'Module', 'Method', 'Endpoint', 'Summary', 'Auth needed', 'Test status', 'HTTP (admin)', 'HTTP (no token)', 'HTTP (low-rights)', 'Response ms (median)', 'Response ms (max)', 'Speed rating', 'Load test (20 parallel x3) p50 ms', 'Load p95 ms', 'Load errors / 60', 'Query/path params', 'Request body fields', 'Test types covered', 'Batches', 'Jira ticket(s)', 'Issue / behaviour', 'Response note', 'Fix status', 'Retest result', 'Date tested'];

const count = (f) => rows.reduce((a, x) => { const v = f(x); a[v] = (a[v] || 0) + 1; return a; }, {});
const bySt = count((x) => x['Test status']);
const bySp = count((x) => (x['Speed rating'] || 'n/a').replace(/ \(single.*/, ''));
const byMod = {};
rows.forEach((x) => { const o = (byMod[x.Module] = byMod[x.Module] || { t: 0, w: 0, i: 0, s: 0 }); o.t++; if (/^Working/.test(x['Test status'])) o.w++; if (x['Jira ticket(s)']) o.i++; if (/Slow/.test(x['Speed rating'])) o.s++; });

const wb = XLSX.utils.book_new();
const sum = [
  ['API Test Report - 2026-12-04'], [],
  ['Total endpoints (operations)', rows.length], ['GET', rows.filter((x) => x.Method === 'GET').length], ['Write (POST/PUT/PATCH/DELETE)', rows.filter((x) => x.Method !== 'GET').length],
  ['Endpoints with a Jira ticket', rows.filter((x) => x['Jira ticket(s)']).length], [],
  ['Test status', 'Endpoints'], ...Object.entries(bySt).sort((a, b) => b[1] - a[1]), [],
  ['Speed rating (GET median / write sample)', 'Endpoints'], ...Object.entries(bySp), [],
  ['Notes'],
  ['Write endpoints were probed with an empty body (validation + side-effect check), no token, and a low-rights user; real happy-path writes are covered by the tests/qa suites (445 passed / 33 failed before triage).'],
  ['Write-endpoint response times are single samples of a fast rejection, so they say little about real speed. GET times are the median of 5 runs.'],
  ['Destructive endpoints (restore, system-update apply, day-end init, 2FA reset on real users, etc.) were held or run only on test data. See FINDINGS.md.'],
  ['Mobile endpoints (/mobile/*) need a member mobile token; they returned 401 and are marked "Needs mobile login (not tested)".'],
  ['Tickets: ES-760..765, 768, 769, 771..778 are real findings (In Progress). ES-766 docs task. ES-767 and ES-770 were checked and are NOT bugs (suggest close). ES-478 (FD 500s) is Pending by decision.'],
];
const ws0 = XLSX.utils.aoa_to_sheet(sum); ws0['!cols'] = [{ wch: 52 }, { wch: 14 }];
XLSX.utils.book_append_sheet(wb, ws0, 'Summary');

const ws1 = XLSX.utils.json_to_sheet(rows, { header: cols });
ws1['!cols'] = cols.map((c) => ({ wch: { '#': 5, Module: 22, Method: 8, Endpoint: 55, Summary: 45, 'Test status': 34, 'Query/path params': 40, 'Request body fields': 40, 'Issue / behaviour': 50, 'Response note': 40, 'Test types covered': 40, Batches: 32 }[c] || 16 }));
ws1['!autofilter'] = { ref: ws1['!ref'] }; ws1['!freeze'] = { xSplit: 0, ySplit: 1 };
XLSX.utils.book_append_sheet(wb, ws1, 'All endpoints');

const slow = rows.filter((x) => x.Method === 'GET' && x['Response ms (median)'] != null).sort((a, b) => b['Response ms (median)'] - a['Response ms (median)']).slice(0, 25)
  .map((x) => ({ Endpoint: x.Endpoint, 'Median ms': x['Response ms (median)'], 'Max ms': x['Response ms (max)'], 'Speed rating': x['Speed rating'], 'Load p50 ms': x['Load test (20 parallel x3) p50 ms'], 'Load p95 ms': x['Load p95 ms'], 'Load errors / 60': x['Load errors / 60'], Jira: x['Jira ticket(s)'] }));
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(slow), 'Slowest APIs');

const issues = rows.filter((x) => x['Jira ticket(s)']).map((x) => ({ Method: x.Method, Endpoint: x.Endpoint, 'Test status': x['Test status'], Jira: x['Jira ticket(s)'], Issue: x['Issue / behaviour'], 'Fix status': x['Fix status'], 'Retest result': '' }));
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(issues), 'Issues by endpoint');

const tix = [
  ['ES-760', 'Medium', 'Utilities global/transactions search always 400'], ['ES-761', 'Medium', 'Member lookup inconsistent across endpoints'],
  ['ES-762', 'High', 'Reverse voucher without reason'], ['ES-763', 'Medium', '201 success on empty body (ledger-posting, calculate-interest)'],
  ['ES-764', 'Low', 'Empty update / bare delete accepted'], ['ES-765', 'Medium', 'Admin triggers open to low-rights user'],
  ['ES-766', 'Task', 'Swagger gaps (docs regenerated)'], ['ES-767', 'n/a', 'Demand import duplicates - NOT a bug (suggest close)'],
  ['ES-768', 'Medium', 'Date validation (loan application, balance transfer)'], ['ES-769', 'Medium', 'Notifications: empty recipients, duplicates'],
  ['ES-770', 'n/a', 'Head balance - NOT a bug (suggest close)'], ['ES-771', 'Highest', 'Empty body closes financial year 1'],
  ['ES-772', 'Medium', 'Empty-body admin actions; low-rights passes auth'], ['ES-773', 'High', 'Performance: 13 slow APIs, 3 time out under load'],
  ['ES-774', 'Medium', 'Day-end ignores processDate'], ['ES-775', 'Low', 'Financial year validation; RD close-all unknown year'],
  ['ES-776', 'Medium', 'Saving Bank APIs 403 for admin'], ['ES-777', 'High', '2FA admin reset needs no re-authentication'],
  ['ES-778', 'Low', 'Unknown records answer 200'], ['ES-478', 'Pending', 'FD endpoints 500 on empty body (FD on hold)'],
].map(([k, p, s]) => ({ Ticket: k, Priority: p, Summary: s, 'Jira status': ['ES-766', 'ES-767', 'ES-770', 'ES-478'].includes(k) ? '(see note)' : 'In Progress', Link: `https://thekovain.atlassian.net/browse/${k}` }));
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(tix), 'Jira tickets');

const mods = Object.entries(byMod).map(([m, o]) => ({ Module: m, Endpoints: o.t, 'Working (any)': o.w, 'With Jira ticket': o.i, 'Slow (>1 s)': o.s }));
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mods), 'By module');

const outDir = path.join(root, 'docs', 'api-audit');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'API_Test_Report_2026-12-04.xlsx');
XLSX.writeFile(wb, out);
console.log('written', out, 'rows', rows.length, bySt, 'issues', issues.length);
