'use strict';
// READ ONLY. Explains one member: what the new app holds and what the old system holds, side by side.
//   node scripts/legacy-migration/tools/member-explain.js 610024111
const q = require('./pgq');
const ms = require('./ms');
const m = String(process.argv[2] || '').replace(/\D/g, '');
if (!m) { console.error('usage: node member-explain.js <member number>'); process.exit(1); }
const show = (title, rows) => console.log(`\n== ${title}\n` + (Array.isArray(rows) ? rows.map(r => '  ' + JSON.stringify(r)).join('\n') : JSON.stringify(rows)));
(async () => {
  show('member (new app)', await q(`SELECT mbno::numeric::text mbno, trim(concat_ws(' ', f_name, m_name, l_name)) name, isactive, officeno FROM member_master WHERE mbno::numeric=$1::numeric`, [m]));
  show('balances (new app)', await q(`SELECT compulsory_deposit::float cd, shares::float shares, frsbalance::float frs, regularloan::float regular, emergency_loan_balance::float emergency, rd_amt::float monthly_cd FROM member_balances WHERE mbno::numeric=$1::numeric`, [m]));
  show('OPEN loans (new app)', await q(`SELECT loancaseno::text c, loantype, loan_amt::float amount, no_of_instal n, instal_amt::float instalment, balance::float balance, payment_date::date::text start FROM loan_master WHERE mbno::numeric=$1::numeric AND balance::numeric>0 ORDER BY payment_date`, [m]));
  show('schedule versions of the open loans (new app)', await q(`SELECT sv.loancaseno::text c, sv.version_no v, sv.source, sv.effective_date::date::text effective, sv.opening_principal::float opening, sv.monthly_principal::float principal_emi, (sv.monthly_installment::numeric-sv.monthly_principal::numeric)::float interest_in_emi, sv.installment_count n, sv.delay_months delay FROM loan_schedule_versions sv JOIN loan_master lm ON lm.mbno::numeric=sv.mbno::numeric AND lm.loancaseno::text=sv.loancaseno::text AND lm.balance::numeric>0 WHERE sv.mbno::numeric=$1::numeric ORDER BY sv.loancaseno::text, sv.version_no`, [m]));
  const log = (await q(`SELECT status, cases_processed, repayments_replayed, consolidations_applied, flags, left(error_message,160) err FROM legacy_replay_batch_log WHERE mbno::numeric=$1::numeric`, [m]))[0];
  show('Phase 2 result and flags', log ? { status: log.status, loans: log.cases_processed, repayments: log.repayments_replayed, consolidations: log.consolidations_applied, error: log.err, flags: log.flags } : 'no Phase 2 record (not replayed yet)');
  show('interest credited, last 12 months (new app ledger, head I1002)', await q(`SELECT to_char(trans_date,'YYYY-MM-DD') d, sum(trans_amt)::float amount FROM ledger WHERE mbno::numeric=$1::numeric AND code='I1002' AND trans_type='CR' AND trans_date > current_date - interval '12 months' AND trans_date <= current_date GROUP BY trans_date ORDER BY trans_date`, [m]));
  show('legacy loan rows (MS SQL), since 2024', ms(`SELECT LOANCASENO c,LOANTYPE t,LOAN_AMT la,NO_OF_INSTAL n,INSTAL_AMT ia,ISNULL(Intt_Amount,0) monthly_interest,CONVERT(varchar(10),PAYMENT_DATE,120) start FROM loan_master WHERE MBNO=${m} AND PAYMENT_DATE>='2024-01-01' ORDER BY PAYMENT_DATE`));
  show('legacy payroll demand, last 6 posted months (MS SQL)', ms(`SELECT TOP 6 demand_for_year y,demand_for_month mo,RLN_installment_amount rln_principal,RLN_interest rln_interest,ALN_installment_amount aln_principal,ALN_interest aln_interest,TotalDemand total FROM demand_master WHERE MBNO=${m} AND demand_posted='Y' ORDER BY demand_for_year DESC,demand_for_month DESC`));
  show('legacy ledger, loan heads and interest, last 6 months (MS SQL)', ms(`SELECT CONVERT(varchar(10),TRANS_DATE,120) d,TRANS_TYPE t,CODE,TRANS_AMT amount,RECEIPT_VCHR_NO voucher,VCHR_TYPE vt FROM ledger WHERE MBNO=${m} AND TRANS_DATE>=DATEADD(month,-6,GETDATE()) AND CODE IN ('A1002','A1047','I1002') ORDER BY TRANS_DATE,TRANS_NO`));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
