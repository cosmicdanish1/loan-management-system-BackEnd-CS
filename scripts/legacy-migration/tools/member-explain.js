const q=require('./pgq.js');const ms=require('./ms.js');
(async()=>{
 const p=(t,x)=>console.log(t,JSON.stringify(x));
 p('open loans',await q(`SELECT loancaseno::text c, loantype, loan_amt::float la, no_of_instal n, instal_amt::float ia, balance::float bal, payment_date::date::text pd FROM loan_master WHERE mbno::numeric=610024111 AND balance::numeric>0 ORDER BY payment_date`));
 p('schedule',await q(`SELECT loancaseno::text c, version_no v, source, effective_date::date::text eff, opening_principal::float op, monthly_principal::float mp, (monthly_installment::numeric-monthly_principal::numeric)::float i, installment_count n, delay_months dm FROM loan_schedule_versions WHERE mbno::numeric=610024111 AND loancaseno::text IN ('16003','20609') ORDER BY loancaseno::text, version_no`));
 p('interest credits',await q(`SELECT to_char(trans_date,'YYYY-MM-DD') d, sum(trans_amt)::float a FROM ledger WHERE mbno::numeric=610024111 AND code='I1002' AND trans_type='CR' AND trans_date > current_date - interval '9 months' GROUP BY trans_date ORDER BY trans_date`));
 p('principal repayments 20609',await q(`SELECT payment_date::date::text d, principal_amount::float p, interest_amount::float i FROM loan_repayment_ledger WHERE mbno::numeric=610024111 AND loancaseno::text='20609' ORDER BY payment_date`));
 p('flags',(await q(`SELECT flags FROM legacy_replay_batch_log WHERE mbno::numeric=610024111`))[0]);
 p('legacy loans since 2025',ms("SELECT LOANCASENO c,LOANTYPE t,LOAN_AMT la,NO_OF_INSTAL n,INSTAL_AMT ia,ISNULL(Intt_Amount,0) it,CONVERT(varchar(10),PAYMENT_DATE,120) pd FROM loan_master WHERE MBNO=610024111 AND PAYMENT_DATE>='2024-01-01' ORDER BY PAYMENT_DATE"));
 p('legacy demand last months',ms("SELECT TOP 6 demand_for_year y,demand_for_month m,RLN_installment_amount ri,RLN_interest rint,ALN_installment_amount ai,ALN_interest aint,TotalDemand td FROM demand_master WHERE MBNO=610024111 AND demand_posted='Y' ORDER BY demand_for_year DESC,demand_for_month DESC"));
 p('legacy ledger loan heads since 2026-04',ms("SELECT CONVERT(varchar(10),TRANS_DATE,120) d,TRANS_TYPE t,CODE,TRANS_AMT a,RECEIPT_VCHR_NO v FROM ledger WHERE MBNO=610024111 AND TRANS_DATE>='2026-04-01' AND CODE IN ('A1002','A1047','I1002') ORDER BY TRANS_DATE,TRANS_NO"));
})().catch(e=>console.error('ERR',e.message));
