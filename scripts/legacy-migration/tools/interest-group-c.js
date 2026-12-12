const q = require('./pgq.js');
const path = require('node:path');
const XLSX = require(path.join(q.BACKEND, 'node_modules', 'xlsx'));
const fs = require('fs');
const base = q.REPORTS + '/';
const TRACKER = process.argv[2] || require('node:fs').readdirSync(q.REPORTS).filter(f => /^migration-tracker-.*\.xlsx$/.test(f)).sort().pop();
const idelay = (eff, stored) => { if (!eff) return stored ?? 2; const d = Number(String(eff).slice(8,10)); return (d >= 25 || d <= 5) ? 1 : 2; };
const f = (P, n, rate, delay) => n > 0 ? P * rate / 1200 * (n + 1 + 2 * delay) / (2 * n) : 0;
const near = (a, b, tol = 2) => Math.abs(a - b) <= Math.max(tol, 0.02 * Math.max(a, b));
(async () => {
  const tr = XLSX.readFile(base + TRACKER);
  const all = XLSX.utils.sheet_to_json(tr.Sheets['All members']);
  const C = all.filter(r => r['Group (before)'] === 'C');
  const ids = C.map(r => String(r['Member no']));
  // open loans with their current schedule
  const loans = await q(`
    SELECT lm.mbno::numeric::text m, lm.loancaseno::text c, upper(lm.loantype) lt, lm.rate::float rate, lm.loan_amt::float la, lm.no_of_instal n, lm.intt_amount::float intt, lm.balance::float bal,
           sv.op, sv.sn, sv.eff, sv.delay, sv.mi, (sv.mi IS NOT NULL) has_sched
      FROM loan_master lm
      LEFT JOIN LATERAL (SELECT opening_principal::float op, installment_count sn, effective_date::date::text eff, delay_months delay, (monthly_installment::numeric - monthly_principal::numeric)::float mi
                           FROM loan_schedule_versions s WHERE s.mbno::numeric=lm.mbno::numeric AND s.loancaseno::text=lm.loancaseno::text ORDER BY version_no DESC LIMIT 1) sv ON true
     WHERE lm.balance::numeric > 0 AND lm.mbno::numeric = ANY($1::numeric[])`, [ids]);
  const byM = new Map(); for (const l of loans) (byM.get(l.m) || byM.set(l.m, []).get(l.m)).push(l);
  // interest credits (all, last 12 months) and the date of the repeated one
  const credits = await q(`SELECT mbno::numeric::text m, trans_date::date::text d, sum(trans_amt)::float a FROM ledger WHERE code='I1002' AND trans_type='CR' AND vchr_type IN ('D','R') AND trans_date > (current_date - interval '12 months') AND trans_date <= current_date AND mbno::numeric = ANY($1::numeric[]) GROUP BY mbno::numeric, trans_date::date ORDER BY mbno::numeric, trans_date::date DESC`, [ids]);
  const cr = new Map(); for (const c of credits) (cr.get(c.m) || cr.set(c.m, []).get(c.m)).push(c);
  // the payroll demand of the latest posted months (what was asked), and loans that had a repayment near the paid month (running then)
  const dem = await q(`SELECT mbno::numeric::text m, demand_for_year y, demand_for_month mo, (COALESCE(rln_interest,0)+COALESCE(eln_interest,0)+COALESCE(aln_interest,0)+COALESCE(mln_interest,0))::float di, COALESCE(balance_for_month,0)::float short
    FROM demand_master WHERE demand_posted='Y' AND mbno::numeric = ANY($1::numeric[]) AND make_date(demand_for_year::int, demand_for_month::int, 1) >= (current_date - interval '14 months') ORDER BY mbno::numeric, demand_for_year DESC, demand_for_month DESC`, [ids]);
  const dm = new Map(); for (const d of dem) (dm.get(d.m) || dm.set(d.m, []).get(d.m)).push(d);
  const closed = await q(`SELECT sv.mbno::numeric::text m, sv.loancaseno::text c, sv.opening_principal::float op, sv.installment_count n, sv.annual_rate::float rate, sv.delay_months delay, max(l.payment_date)::date::text lastpay, lm.balance::float bal
      FROM loan_schedule_versions sv JOIN loan_master lm ON lm.mbno::numeric=sv.mbno::numeric AND lm.loancaseno::text=sv.loancaseno::text
      LEFT JOIN loan_repayment_ledger l ON l.mbno::numeric=sv.mbno::numeric AND l.loancaseno::text=sv.loancaseno::text
     WHERE sv.mbno::numeric = ANY($1::numeric[]) AND sv.version_no = (SELECT max(version_no) FROM loan_schedule_versions z WHERE z.mbno::numeric=sv.mbno::numeric AND z.loancaseno::text=sv.loancaseno::text)
     GROUP BY sv.mbno, sv.loancaseno, sv.opening_principal, sv.installment_count, sv.annual_rate, sv.delay_months, lm.balance`, [ids]);
  const cl = new Map(); for (const c of closed) if (!(c.bal > 0)) (cl.get(c.m) || cl.set(c.m, []).get(c.m)).push(c);

  const out = [];
  for (const r of C) {
    const m = String(r['Member no']); const ls = byM.get(m) || [];
    const cs = cr.get(m) || [];
    const cnt = {}; for (const x of cs) cnt[x.a] = (cnt[x.a] || 0) + 1;
    const rep = cs.find(x => cnt[x.a] >= 2);
    const paid = rep ? rep.a : null, paidDate = rep ? rep.d : null;
    const known = Number(r['Loan interest known per month']);
    const formulaOpen = ls.reduce((s, l) => s + (l.has_sched ? f(l.op, l.sn, l.rate, idelay(l.eff, l.delay)) : f(l.la, l.n, l.rate, 1)), 0);
    // loans closed whose last repayment is on/after the paid month start: they were running when the interest was paid
    const closedThen = (cl.get(m) || []).filter(c => c.lastpay && paidDate && c.lastpay >= paidDate.slice(0, 7) + '-01');
    const formulaClosed = closedThen.reduce((s, c) => s + f(c.op, c.n, c.rate, c.delay ?? 2), 0);
    const demands = dm.get(m) || [];
    const demandPaidMonth = demands.find(d => paidDate && `${d.y}-${String(d.mo).padStart(2, '0')}` === paidDate.slice(0, 7)) || demands[0];
    const demandLatest = demands[0];
    let cat, action;
    if (paid === null) { cat = 'C0. No repeated interest payment found'; action = 'Manual: payment history too thin'; }
    else if (near(formulaOpen, paid)) { cat = 'C1. Formula of the open loans equals the interest paid: stored schedule interest is wrong'; action = 'Migration fix: use the formula figures (verified by the interest paid)'; }
    else if (closedThen.length && near(formulaOpen + formulaClosed, paid)) { cat = 'C2. Paid interest includes loans that have since closed: schedule is right'; action = 'No fix: explained (interest of loans closed after the payment month)'; }
    else if (demandLatest && near(demandLatest.di, known) && !near(known, paid)) { cat = 'C3. Payroll demanded the loan interest but collected less or more: schedule matches the demand'; action = 'No schedule fix: short or extra recovery, check payroll'; }
    else if (demandPaidMonth && near(demandPaidMonth.di, paid)) {
      const maxOnBal = ls.reduce((a, l) => a + l.bal * l.rate / 1200 * 1.25, 0);
      if (paid > maxOnBal) { cat = 'C4c. Paid interest equals the payroll demand but is more than the open loans can carry'; action = 'Manual: part of it belongs to loans that are no longer open, ask the society'; }
      else if (ls.length === 1) { cat = 'C4a. One open loan: the whole payroll interest belongs to it'; action = 'Migration fix, exact: schedule interest = interest paid'; }
      else { cat = 'C4b. Several open loans share the payroll interest'; action = 'Migration fix, split by formula, flagged for confirmation'; }
    }
    else if (known > 0 && Math.abs(known - paid) / paid <= 0.05) { cat = 'C5. Within 5%: rounding or timing'; action = 'No fix: negligible'; }
    else { cat = 'C6. Not explained'; action = 'Manual check with the society'; }
    out.push({ ...r, cat, action, formulaOpen: Math.round(formulaOpen), formulaClosed: Math.round(formulaClosed), paid, paidDate, demandThatMonth: demandPaidMonth ? Math.round(demandPaidMonth.di) : '', demandLatest: demandLatest ? Math.round(demandLatest.di) : '' });
  }
  const cnt = {}; for (const o of out) cnt[o.cat] = (cnt[o.cat] || 0) + 1;
  console.log(JSON.stringify({ groupC: out.length, cnt }, null, 1));
  fs.writeFileSync('c-groupC-v2.json', JSON.stringify(out));
  for (const k of Object.keys(cnt)) console.log(k, JSON.stringify(out.filter(o => o.cat === k).slice(0, 3).map(o => [o['Member no'], o['Loan interest known per month'], o.paid, o.formulaOpen, o.formulaClosed, o.demandThatMonth, o.demandLatest])));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
