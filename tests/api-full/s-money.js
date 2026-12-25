const { run } = require('./scen');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const file = (extra = {}) => { const f = new FormData(); f.append('file', new Blob([PNG], { type: 'image/png' }), 'apitest.png'); for (const [k, v] of Object.entries(extra)) f.append(k, v); return f; };
let TODAY = '2026-12-25';

run('money', async ({ call, db, check, stamp }) => {
  TODAY = (await call('get', '/utilities/working-date')).d?.date || TODAY;
  await call('put', '/admin/users/207', { allowPassTransactions: true });
  await call('put', '/admin/users/210', { allowPassTransactions: true });
  await call('put', '/admin/users/207/menu-rights', { menuIds: [1] });
  const name = () => 'Z' + [...(stamp + Math.floor(Math.random() * 1000))].map((c) => 'ABCDEFGHIJ'[c]).join('');
  const mem = (o = {}) => ({ prefix: 'MR', f_name: 'APITEST', m_name: '', l_name: name(), sex: 'M', desig: 'CLERK', present_address: 'API ROAD', permanent_address: 'API ROAD', wingno: '1', officeno: 1, age: '30', dob: '1995-05-05', dor: '2045-05-05',
    gross_salary: 90000, basic_pay: 60000, nominee_name: 'NOM', nominee_address: 'X', nominee_relation: 'SPOUSE', declare_date: TODAY, memb_date: '2026-04-05', flg_incometax: 'N', flg_insured: 'N', insureamt: 0, remarks: 'API TEST', dept_name: 'QA',
    isactive: 'Y', flg_retire: 'N', phoneno: '', fathers_name: 'F', compulsory_deposit: 500, share_amount: 1000, cast_category: '', ...o });
  const mk = async () => (await call('post', '/members/save-member', mem())).d?.mbno;
  const A = await mk(), B = await mk(), C = await mk(), E = await mk();
  if (!A || !B || !C) return;
  console.log('  members', A, B, C, E);
  // ledger balance per voucher
  const balanced = async (no, label) => {
    const [r] = await db(`select coalesce(sum(case when trans_type='DR' then trans_amt end),0)::numeric dr, coalesce(sum(case when trans_type='CR' then trans_amt end),0)::numeric cr, count(*)::int n from ledger where receipt_vchr_no=$1`, [String(no)]);
    check(`${label}: ledger legs exist and DR = CR for ${no}`, r.n > 0 && Number(r.dr) === Number(r.cr), JSON.stringify(r));
  };

  // member maintenance
  await call('post', '/members/save-member', mem({ mbno: A, present_address: 'NEW ADDRESS' }));
  await call('patch', `/members/${E}`, { occupation: 'Clerk' }, { want: 410, note: 'route switched off on purpose' });
  await call('post', `/member-status/${E}/inactive`, { reason: 'API test', force: true });
  await call('post', `/member-status/${E}/reactivate`, { reason: 'API test' });
  await call('post', '/admin/members/transfer', { memberNo: E, newOfficeId: 2 });
  await call('patch', `/admin/member-funds/${E}`, { sharesOpeningBalance: 0, sharesInstallment: 100, monthlyContributionOpeningBalance: 0, monthlyContributionInstallment: 100, compulsoryDepositOpeningBalance: 0, compulsoryDepositInstallment: 100, loanExecutionReceipt: 0, suspenseBalance: 0, rlnOpBal: 0, rlnAmt: 0, elnOpBal: 0, elnAmt: 0 });
  await call('patch', `/admin/member-balances/${E}`, { shares: 1000, rdAmount: 0, savingAmount: 0, loanBalance: 0, emergencyLoanBalance: 0, frsBalance: 0 });

  // uploads
  await call('post', `/members/master/${A}/signature`, file(), { form: true });
  await call('get', `/members/master/${A}/signature`);
  await call('delete', `/members/master/${A}/signature`);
  await call('post', `/members/master/${A}/photo/profile`, file(), { form: true });
  await call('get', `/members/master/${A}/photo/profile`);
  await call('delete', `/members/master/${A}/photo/profile`);
  const doc = await call('post', `/members/master/${A}/document`, file({ docType: 'AADHAR' }), { form: true });
  const docs = await call('get', `/members/master/${A}/documents`);
  const docId = doc.d?.id ?? docs.d?.[0]?.id;
  if (docId) { await call('get', `/members/master/${A}/document/${docId}`); await call('delete', `/members/master/${A}/document/${docId}`); }
  const bad = new FormData(); bad.append('file', new Blob([Buffer.from('<?php echo 1; ?>')], { type: 'image/png' }), 'x.php');
  await call('post', `/members/master/${A}/photo/profile`, bad, { form: true, want: '4xx', note: 'non-image file' });

  // loan lifecycle
  await call('get', `/loans/eligibility/${A}?loanType=RLN`);
  await call('post', '/loans/calculate-emi', { principal: 50000, annualRate: 10, tenureMonths: 24 });
  await call('post', '/loans/amortization-schedule', { principal: 50000, annualRate: 10, tenureMonths: 24, startDate: TODAY });
  const apply = async (m, amt, type = 'RLN') => (await call('post', '/loans/loan-application', { memberNo: m, loanType: type, loanAmount: amt, noOfInstallments: 24, reason: 'API test', applDate: TODAY, surety1: B })).d?.loanCaseNo;
  const disburse = async (m, amt) => {
    const c = await apply(m, amt);
    if (!c) return {};
    await call('patch', `/loans/surety/${c}`, { surety1: B, surety2: m === C ? A : C });
    await call('post', `/loans/sanction-preview/${c}`, { sanctionedAmount: amt, noOfInstallments: 24 });
    await call('patch', `/loans/sanction/${c}`, { sanctionedAmount: amt, noOfInstallments: 24, sanctionDate: TODAY, sanctionedBy: 'API' });
    
    const v = await call('post', '/transactions/loan-voucher', { loanCaseNo: c, paymentMode: 'cash', narration: 'API disbursement', breakdown: [{ rp: 'Payment', amount: amt }] });
    const no = v.d?.voucherNo || v.d?.voucherNumber;
    if (!no) return { c };
    await call('post', `/transactions/pass/${no}`, {}, { want: '4xx', note: 'maker passing own voucher' });
    const p = await call('post', `/transactions/pass/${no}`, {}, { user: 'checker', note: 'second officer passes disbursement' });
    if (p.ok) await balanced(no, 'loan disbursement');
    return { c, no };
  };
  const L = await disburse(A, 50000);
  console.log('  loan case', L.c, 'voucher', L.no);
  if (L.c) {
    const bal = async () => Number((await db('select balance from loan_master where mbno::text=$1 and loancaseno::text=$2', [String(A), String(L.c)]))[0]?.balance);
    check('loan row created with full balance after pass', (await bal()) === 50000, await bal());
    for (const u of [`/loans/case/${L.c}`, `/loans/master/${L.c}?memberNo=${A}&loantype=RLN`, `/loans/master/${L.c}/emi-schedule?mbno=${A}&loantype=RLN`, `/loans/position/${A}/${L.c}?loantype=RLN`, `/loans/due-status/${L.c}?mbno=${A}&loantype=RLN`, `/loans/case/${L.c}/repayment-summary?mbno=${A}&loantype=RLN`, `/loans/member/${A}/all`, `/print-voucher/${L.no}`, `/reports/loan-nil-certificate/${B}`]) await call('get', u);
    await call('post', '/loans/repayment/preview', { mbno: A, loancaseno: String(L.c), loantype: 'RLN', amount: 100, asOfDate: TODAY });
    const hold = await call('post', '/loans/repayment/hold', { asOfDate: TODAY, mbno: A, loancaseno: String(L.c), loantype: 'RLN', amount: 100, narration: 'API', paymentMode: 'cash' });
    await call('post', '/loans/position/acknowledge', { mbno: A, loancaseno: String(L.c), code: 'API', date: TODAY, amount: 1 });
    await call('post', '/loans/repayment', { mbno: A, loancaseno: String(L.c), paymentAmount: 1000, narration: 'API repay' }, { want: '4xx', note: 'direct posting is switched off' });
    await call('post', '/loans/reagreement/quote', { mbno: String(A), loancaseno: String(L.c), loantype: 'RLN', newInstallments: 36, applicationDate: TODAY });
    const ag = await call('post', '/loans/reagreement/apply', { mbno: String(A), loancaseno: String(L.c), loantype: 'RLN', newInstallments: 36, newRate: 10, applicationDate: TODAY, reason: 'API test' });
    const agId = ag.d?.id ?? ag.d?.reagreementId;
    if (agId) await call('post', `/loans/reagreement/${agId}/cancel`, { reason: 'API test' });
    const q = await call('post', `/loans/early-closure/quote/${L.c}`, { mbno: String(A), loantype: 'RLN', closureDate: TODAY });
    const h = await call('post', `/loans/early-closure/hold/${L.c}`, { mbno: String(A), loantype: 'RLN', closureDate: TODAY, paymentMode: 'cash', narration: 'API close' });
    const hv = h.d?.voucherNo || h.d?.voucherNumber;
    if (hv) {
      const p = await call('post', `/transactions/pass/${hv}`, {}, { user: 'checker' });
      if (p.ok) { await balanced(hv, 'early closure'); check('loan balance is zero after early closure', (await bal()) === 0, await bal()); }
    }
  }
  const L2 = await disburse(C, 30000);
  if (L2.no) {
    await call('post', `/transactions/reverse/${L2.no}`, {}, { user: 'checker', want: '4xx', note: 'reversal without confirmation' });
    const rv = await call('post', `/transactions/reverse/${L2.no}`, { confirmReverse: true, reason: 'API test' }, { user: 'checker' });
    if (rv.ok) { const rows = await db('select balance from loan_master where mbno::text=$1 and loancaseno::text=$2', [String(C), String(L2.c)]); check('reversing disbursement removes the loan balance', rows.length === 0 || Number(rows[0].balance) === 0, JSON.stringify(rows)); }
  }

  // general vouchers
  const rcpt = (o = {}) => ({ voucherType: 'RECEIPT', voucherDate: TODAY, description: 'API receipt', memberId: A, paymentMethod: 'CASH', transactions: [{ amount: 500, code: 'L1004', description: 'API line' }], ...o });
  for (const type of ['RECEIPT', 'PAYMENT']) {
    const v = await call('post', '/transactions/voucher', rcpt({ voucherType: type }));
    const no = v.d?.voucherNo;
    if (!no) continue;
    await call('get', `/transactions/voucher/${no}`);
    const p = await call('post', `/transactions/pass/${no}`, {}, { user: 'checker' });
    if (p.ok) { await balanced(no, type + ' voucher'); await call('post', `/transactions/pass/${no}`, {}, { user: 'checker', want: '4xx', note: 'double pass' }); }
    await call('delete', `/transactions/voucher/${no}?reason=test`, undefined, { want: '4xx', note: 'delete posted voucher' });
    await call('post', `/transactions/reverse/${no}`, { confirmReverse: true, reason: 'API test' }, { user: 'checker' });
  }
  const v = await call('post', '/transactions/voucher', rcpt());
  if (v.d?.voucherNo) await call('delete', `/transactions/voucher/${v.d.voucherNo}?reason=api+test`);

  const [head] = (await call('get', '/transactions/cd/income-heads')).d || [];
  const hc = head?.code || head?.headCode || 'L1004';
  const cdBody = (n) => ({ incomeHeadCode: hc, totalAmount: 30, narration: n, distributions: [{ memberNo: Number(A), memberName: 'a', currentBalance: 0, postAmount: 10 }, { memberNo: Number(B), memberName: 'b', currentBalance: 0, postAmount: 20 }] });
  const cd = await call('post', '/transactions/cd/post', { incomeHeadCode: hc, totalAmount: 30, narration: 'API CD', distributions: [{ memberNo: Number(A), memberName: 'a', currentBalance: 0, postAmount: 10 }, { memberNo: Number(B), memberName: 'b', currentBalance: 0, postAmount: 20 }] });
  await call('post', '/transactions/cd/charge', cdBody('API charge'));
  const j = await call('post', '/transactions/journal/post', { transferType: 'headToHead', narration: 'API journal', rows: [{ code: 'L1004', debit: 100, credit: 0 }, { code: 'L1001', debit: 0, credit: 100 }] });
  if (j.d?.voucherNo) {
    await call('get', `/print-voucher/journal/${j.d.voucherNo}`);
    const p = await call('post', `/transactions/pass/${j.d.voucherNo}`, {}, { user: 'checker' });
    if (p.ok) await balanced(j.d.voucherNo, 'journal');
  }
  await call('post', '/transactions/member-balance-transfer/generate', { debitHead: 'L1004', creditHead: 'L1001', creditLimit: 100, balanceAsOn: TODAY });
  await call('post', '/transactions/member-balance-transfer/post', { entries: [{ mbno: String(A), dbAmt: 10, crAmt: 10 }], debitHead: 'L1004', creditHead: 'L1001', balanceAsOn: TODAY });
  await call('post', '/transactions/fix-trans-types', {}, { want: '4xx', note: 'maintenance route without confirmation' });

  await call('delete', `/members/${A}`, undefined, { want: '4xx', note: 'delete member with history' });
  const F = await mk();
  if (F) await call('delete', `/members/${F}`);
});
