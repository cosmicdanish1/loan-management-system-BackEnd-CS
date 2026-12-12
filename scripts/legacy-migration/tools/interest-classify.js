const q = require('./pgq.js');
const path = require('node:path');
const XLSX = require(path.join(q.BACKEND, 'node_modules', 'xlsx'));
const TODAY = new Date().toISOString().slice(0, 10);
const f = (P, n, rate, delay) => P * rate / 1200 * (n + 1 + 2 * delay) / (2 * n);
(async () => {
  const loans = await q(`
    SELECT lm.mbno::numeric::text m, lm.loancaseno::text c, upper(lm.loantype) lt, lm.rate::float rate, lm.loan_amt::float la, lm.no_of_instal n, lm.instal_amt::float ia, lm.intt_amount::float intt, lm.balance::float bal, lm.payment_date::date::text pd,
      sv.mi, sv.op, sv.sn, sv.delay, (sv.mi IS NOT NULL) has_sched
    FROM loan_master lm
    LEFT JOIN LATERAL (SELECT (monthly_installment::numeric - monthly_principal::numeric)::float mi, opening_principal::float op, installment_count sn, delay_months delay
                         FROM loan_schedule_versions s WHERE s.mbno::numeric=lm.mbno::numeric AND s.loancaseno::text=lm.loancaseno::text ORDER BY version_no DESC LIMIT 1) sv ON true
    WHERE lm.balance::numeric > 0 ORDER BY lm.mbno::numeric, lm.loancaseno::text`);
  const credits = await q(`SELECT mbno::numeric::text m, trans_date::date::text d, sum(trans_amt)::float a FROM ledger WHERE code='I1002' AND trans_type='CR' AND vchr_type IN ('D','R') AND trans_date >= (now() - interval '12 months') GROUP BY mbno::numeric, trans_date::date`);
  const names = await q(`SELECT mbno::numeric::text m, trim(concat_ws(' ', f_name, m_name, l_name)) name, isactive FROM member_master`);
  const nm = new Map(names.map(x => [x.m, x]));
  const byMember = new Map();
  for (const l of loans) { (byMember.get(l.m) || byMember.set(l.m, []).get(l.m)).push(l); }
  const cr = new Map();
  for (const c of credits) { (cr.get(c.m) || cr.set(c.m, []).get(c.m)).push(c); }
  const paidOf = (m) => { // the amount credited repeatedly; latest repeated amount wins
    const a = (cr.get(m) || []).sort((x, y) => y.d.localeCompare(x.d));
    const cnt = {}; for (const x of a) cnt[x.a] = (cnt[x.a] || 0) + 1;
    for (const x of a) if (cnt[x.a] >= 2) return x.a;
    return null;
  };
  const rows = [];
  for (const [m, ls] of byMember) {
    const info = nm.get(m) || {};
    let known = 0; const unknown = [];
    for (const l of ls) {
      let k = null;
      if (!(l.rate > 0)) k = 0;
      else if (l.has_sched) k = l.mi > 0 ? l.mi : null;
      else k = l.intt > 0 ? l.intt : null;
      if (k === null) unknown.push(l); else known += k;
    }
    const paid = paidOf(m);
    let cls, note, suggestion = '';
    if (paid === null) {
      cls = unknown.length ? 'E. Cannot test: no interest paid in the last 12 months, and the loan interest is unknown' : 'D. Cannot test: no interest paid in the last 12 months (loan interest is known)';
      note = 'No repeated interest credit in the old ledger in the last 12 months';
    } else if (unknown.length === 0) {
      cls = Math.abs(known - paid) <= 2 ? 'A. Correct already: loans\' interest equals the interest paid' : 'C. Check: loans\' interest does not equal the interest paid';
      note = `Loans' interest ${Math.round(known)} vs paid ${paid}`;
    } else if (unknown.length === 1 && paid - known > 2) {
      cls = 'B. Fix exactly: one loan with unknown interest, the rest of the paid interest belongs to it';
      suggestion = `${unknown[0].c}: ${Math.round(paid - known)}`; note = `Paid ${paid} - known ${Math.round(known)} = ${Math.round(paid - known)} for loan ${unknown[0].c}`;
    } else if (unknown.length >= 2 && paid - known > 2) {
      const fs = unknown.map(l => f(l.has_sched ? l.op : l.la, l.has_sched ? l.sn : l.n, l.rate, l.has_sched ? (l.delay ?? 2) : 1));
      const tot = fs.reduce((a, b) => a + b, 0) || 1;
      cls = 'C2. Check: two or more loans with unknown interest share the paid interest (split by formula)';
      suggestion = unknown.map((l, i) => `${l.c}: ${Math.round((paid - known) * fs[i] / tot)}`).join(' ; '); note = `Paid ${paid} - known ${Math.round(known)} = ${Math.round(paid - known)} to split over ${unknown.length} loans`;
    } else {
      cls = 'C. Check: loans\' interest does not equal the interest paid';
      note = `Loans' interest ${Math.round(known)} vs paid ${paid}; ${unknown.length} loan(s) with unknown interest but nothing left to give them`;
    }
    rows.push({ 'Member no': m, 'Member name': info.name || '', 'Active in old system': info.isactive || '', 'Open loans': ls.length, 'Open loans (case:type:schedule?)': ls.map(l => `${l.c}:${l.lt}:${l.has_sched ? 'schedule' : 'no schedule'}`).join(' ; '), 'Loans with unknown interest': unknown.map(l => l.c).join(' ; '), 'Known loan interest per month': Math.round(known), 'Interest paid per month (old ledger)': paid ?? '', 'Class': cls, 'Working': note, 'Suggested interest for unknown loans': suggestion, 'Your check (Y / correct figure)': '' });
  }
  const cnt = {}; for (const r of rows) cnt[r.Class] = (cnt[r.Class] || 0) + 1;
  console.log(JSON.stringify({ openLoanMembers: rows.length, cnt }, null, 1));
  // within-5% for class C
  const wb = XLSX.utils.book_new();
  const order = Object.keys(cnt).sort();
  const sum = [['Class', 'Members']]; for (const k of order) sum.push([k, cnt[k]]); sum.push(['Total members with an open loan', rows.length]);
  const s = XLSX.utils.aoa_to_sheet(sum); s['!cols'] = [{ wch: 110 }, { wch: 12 }]; XLSX.utils.book_append_sheet(wb, s, 'Summary');
  const cols = [10, 24, 10, 8, 60, 22, 14, 16, 90, 70, 50, 24].map(w => ({ wch: w }));
  const sheetOf = (name, filter) => { const w = XLSX.utils.json_to_sheet(rows.filter(filter)); w['!cols'] = cols; XLSX.utils.book_append_sheet(wb, w, name); };
  sheetOf('B Fix exactly', r => r.Class.startsWith('B.'));
  sheetOf('C Check', r => r.Class.startsWith('C.') || r.Class.startsWith('C2.'));
  sheetOf('D E Cannot test', r => r.Class.startsWith('D.') || r.Class.startsWith('E.'));
  sheetOf('A Correct already', r => r.Class.startsWith('A.'));
  const file = path.join(q.REPORTS, `members-interest-check-${TODAY}.xlsx`);
  XLSX.writeFile(wb, file); console.log(file);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
