'use strict';
// READ ONLY. Finds members whose data is perfect, for a client demo: Phase 2 finished, one open loan per type, and the
// CD/RD, shares, FRS and regular/emergency loan balances equal what the OLD database says (independent calculation).
//   node scripts/legacy-migration/tools/perfect-members.js [how many, default 10]
const q = require('./pgq');
const ms = require('./ms');
const want = Number(process.argv[2] || 10);
(async () => {
  const cand = await q(`WITH done AS (SELECT mbno::numeric m, repayments_replayed reps FROM legacy_replay_batch_log WHERE status='done' AND dry_run=false AND jsonb_array_length(COALESCE(flags,'[]'::jsonb))=0),
     open AS (SELECT mbno::numeric m, count(*) n_open, count(DISTINCT upper(loantype)) n_types, sum(balance::numeric) outstanding FROM loan_master WHERE balance::numeric>0 GROUP BY 1)
   SELECT d.m::text mbno, d.reps, o.n_open, mb.compulsory_deposit::float cd, mb.shares::float shares, mb.frsbalance::float frs, mb.regularloan::float rl, mb.emergency_loan_balance::float el,
          trim(concat_ws(' ', mm.f_name, mm.m_name, mm.l_name)) name
     FROM done d JOIN open o ON o.m=d.m AND o.n_open=o.n_types JOIN member_balances mb ON mb.mbno::numeric=d.m JOIN member_master mm ON mm.mbno::numeric=d.m
    WHERE mb.compulsory_deposit>10000 AND mb.shares>0 AND (mb.regularloan+mb.emergency_loan_balance)=o.outstanding ORDER BY d.reps DESC LIMIT 300`);
  if (!cand.length) { console.log('no candidates'); return; }
  const ids = cand.map(c => c.mbno).join(',');
  const net = (code, sign) => `(SELECT MBNO,SUM(CASE WHEN TRANS_TYPE='${sign[0]}' THEN TRANS_AMT WHEN TRANS_TYPE='${sign[1]}' THEN -TRANS_AMT END) n FROM ledger WHERE CODE='${code}' GROUP BY MBNO)`;
  const L = ms(`SELECT f.MBNO m, f.CDOPBAL+ISNULL(a.n,0) cd, f.SHAREOPBAL+ISNULL(b.n,0) shares, (f.MDOPBAL+ISNULL(c.n,0))+(f.MD1_OPBAL+ISNULL(e.n,0)) frs, ISNULL(o.rl,0)+ISNULL(r.n,0) rl, ISNULL(o.el,0)+ISNULL(x.n,0) el
     FROM fundsmaster f LEFT JOIN ${net('L1004', ['CR', 'DR'])} a ON a.MBNO=f.MBNO LEFT JOIN ${net('L1001', ['CR', 'DR'])} b ON b.MBNO=f.MBNO LEFT JOIN ${net('L1002', ['CR', 'DR'])} c ON c.MBNO=f.MBNO LEFT JOIN ${net('L1045', ['CR', 'DR'])} e ON e.MBNO=f.MBNO
     LEFT JOIN ${net('A1002', ['DR', 'CR'])} r ON r.MBNO=f.MBNO LEFT JOIN ${net('A1047', ['DR', 'CR'])} x ON x.MBNO=f.MBNO
     LEFT JOIN (SELECT MBNO,SUM(CASE WHEN LOANTYPE='RLN' THEN OPENBALANCE ELSE 0 END) rl, SUM(CASE WHEN LOANTYPE<>'RLN' THEN OPENBALANCE ELSE 0 END) el FROM loan_master GROUP BY MBNO) o ON o.MBNO=f.MBNO WHERE f.MBNO IN (${ids})`);
  const lm = new Map(L.map(r => [String(r.m), r]));
  const near = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.5;
  const good = cand.filter(c => { const l = lm.get(c.mbno); return l && near(l.cd, c.cd) && near(l.shares, c.shares) && near(l.frs, c.frs) && near(l.rl, c.rl) && near(l.el, c.el); });
  console.log(`${cand.length} candidates, ${good.length} tie exactly to the old database; first ${want}:`);
  for (const g of good.slice(0, want)) console.log(JSON.stringify(g));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
