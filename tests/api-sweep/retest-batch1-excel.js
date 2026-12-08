// Adds batch-1 retest columns (GET endpoints) to the report and writes a NEW file; the original is left untouched.
const path = require('path'), XLSX = require('xlsx');
const d = __dirname, dir = path.join(d, '..', '..', 'docs', 'api-audit');
const eff = (a, b) => { const m = new Map(a.map((x) => [x.path, x])); for (const y of b) m.set(y.path, y); return m; };
const O = eff(require('./batch1-results-before-fix.json'), require('./batch1b-results-before-fix.json'));
const N = eff(require('./batch1-results.json'), require('./batch1b-results.json'));
const wb = XLSX.readFile(path.join(dir, 'API_Test_Report_2026-12-04.xlsx'));
const rows = XLSX.utils.sheet_to_json(wb.Sheets['All endpoints']);
const log = [];
for (const r of rows) {
  r['Retest date'] = r['Retest date'] || ''; r['Retest HTTP'] = ''; r['Retest ms (single call)'] = ''; r['Retest verdict'] = '';
  if (r.Method !== 'GET') continue;
  const p = r.Endpoint.replace('/api/v1', ''), o = O.get(p), n = N.get(p);
  if (!n || n.status === 'SKIPPED') continue;
  r['Retest date'] = '2026-12-05'; r['Retest HTTP'] = n.status; r['Retest ms (single call)'] = n.ms;
  const bad = (s) => s === 403 || s >= 500 || (s === 400 && /Database/.test(r['Test status']));
  let v;
  if (n.status === 401) v = 'Not retested (needs mobile token)';
  else if (r['Jira ticket(s)'] && /ES-773/.test(r['Jira ticket(s)'])) v = n.ms < 500 ? 'FIXED - now fast (' + o.ms + ' -> ' + n.ms + ' ms)' : 'STILL SLOW (' + o.ms + ' -> ' + n.ms + ' ms); needs p50 in Batch 5';
  else if (r['Jira ticket(s)'] && n.status === 200 && o.status !== 200) v = 'FIXED (' + o.status + ' -> 200)';
  else if (r['Jira ticket(s)'] && n.status === o.status && bad(n.status)) v = 'STILL FAILING (' + n.status + ')';
  else if (r['Jira ticket(s)'] && n.status !== o.status) v = 'CHANGED (' + o.status + ' -> ' + n.status + ') - check';
  else if (o && n.status !== o.status) v = n.status === 200 ? 'IMPROVED (' + o.status + ' -> 200)' : 'CHANGED (' + o.status + ' -> ' + n.status + ')';
  else v = 'Same result';
  r['Retest verdict'] = v; r['Retest result'] = v;
  if (r['Jira ticket(s)'] || /IMPROVED|CHANGED/.test(v)) log.push({ Endpoint: r.Endpoint, Jira: r['Jira ticket(s)'], Before: o && o.status, After: n.status, 'Before ms': o && o.ms, 'After ms': n.ms, Verdict: v });
}
const cols = Object.keys(rows[0]);
wb.Sheets['All endpoints'] = XLSX.utils.json_to_sheet(rows, { header: cols });
wb.Sheets['All endpoints']['!cols'] = cols.map((c) => ({ wch: /Endpoint|Summary|Issue|Test types|Retest verdict/.test(c) ? 45 : 16 }));
wb.Sheets['All endpoints']['!autofilter'] = { ref: wb.Sheets['All endpoints']['!ref'] };
const sheet = XLSX.utils.json_to_sheet(log); sheet['!cols'] = [{ wch: 55 }, { wch: 18 }, { wch: 8 }, { wch: 8 }, { wch: 10 }, { wch: 10 }, { wch: 55 }];
if (wb.SheetNames.includes('Retest batch 1')) { delete wb.Sheets['Retest batch 1']; wb.SheetNames = wb.SheetNames.filter((x) => x !== 'Retest batch 1'); }
XLSX.utils.book_append_sheet(wb, sheet, 'Retest batch 1');
const out = path.join(dir, 'API_Test_Report_2026-12-05.xlsx');
XLSX.writeFile(wb, out);
const c = {}; rows.filter((r) => r['Retest verdict']).forEach((r) => { const k = r['Retest verdict'].split(' (')[0].split(' - ')[0]; c[k] = (c[k] || 0) + 1; });
console.log(out, c); console.log(log.map((x) => `${x.Verdict} | ${x.Jira} | ${x.Endpoint}`).join('\n'));
