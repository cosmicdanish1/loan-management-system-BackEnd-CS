// Second pass with exact field names for routes the first pass had guessed.
const { run } = require('./scen');
run('misc2', async ({ call, db, stamp }) => {
  const D = (await call('get', '/utilities/working-date')).d?.date;
  const M = '990042520';
  let r = await call('post', '/society-calendar', { title: 'APITEST event', startDate: '2026-12-28', endDate: '2026-12-28', type: 'MEETING', message: 'x' });
  if (r.d?.id) { await call('put', `/society-calendar/${r.d.id}`, { title: 'APITEST event upd', startDate: '2026-12-29', endDate: '2026-12-29', type: 'OTHER', message: 'y' }); await call('delete', `/society-calendar/${r.d.id}`); }
  await call('post', '/onboarding/checklist', { item: 'tour' });
  await call('post', '/onboarding/event', { event: 'start' });
  await call('put', '/onboarding/preference', { mode: 'default' });
  await call('put', '/onboarding/global-mode', { mode: 'first' });
  await call('post', '/client-logs', { entries: [{ level: 'info', message: 'api test', route: '/apitest', timestamp: new Date().toISOString() }] });
  await call('post', '/notifications/queue-manual', { memberNo: M, channel: 'SMS', recipient: '9000000000', message: 'API test queue' });
  await call('post', '/support-public', { clientRef: 'apitest-' + stamp, reporterName: 'API Test', contact: '9000000000', situation: 'OTHER', subject: 'API test', description: 'API test from the isolated server' });
  const calc = { activeLoans: [], activeMembers: 100, adjustment: 0, alreadyPaid: 0, annualRate: 10, apInterest: 0, applicationDate: D, asOfDate: D, avgRepaidPct: 50, balanceEvents: [], balances: [{ month: 1, balance: 1000 }], calcDate: D, cdBalance: 1000, closureDate: D, currentRd: 1000, currentShare: 1000, depositDate: '2026-04-01', dividendRate: 10, dueMonthDate: '2026-07-01', existingBalance: 1000, existingOutstanding: 1000, fromDate: '2026-04-01', fullInterestEligible: true, fyStartDate: '2026-04-01', graceDay: 10, guaranteedLoansClear: true, guarantorFor: 0, hasLoanHistory: true, installments: 12, interestAdjustment: 0, joinDate: '2020-01-01', loanAmount: 100000, loanType: 'RLN', loansWithPenalty: 0, lockedRd: 0, lumpSum: 1000, monthlyAmount: 1000, monthlyPrincipal: 1000, nrInterest: 0, oldClosureInterest: 0, openingBalance: 1000, outstandingPrincipal: 10000, penalRate: 2, penaltyEnabled: true, principal: 100000, principalAdjustment: 0, principalDue: 1000, rdBalance: 10000, rdLockedElsewhere: 0, sanctionedAmount: 100000, shareBalance: 1000, shareCapital: 100000, smDiv: 365, smPct: 1, suspenseBalance: 0, tenureYears: 1, toDate: D, totalRd: 10000, transactions: [] };
  for (const k of ['closure', 'penalty', 'sb-interest', 'fd-interest', 'rd-interest', 'loan-against-rd', 'consolidation', 'reagreement', 'dividend', 'insurance']) await call('post', `/society-calculator/${k}`, calc);
  await call('post', '/reports/cashbook/monthly', { month: 'August', year: 2026 });
  await call('post', '/reports/member/balance-range', { minBalance: 0, maxBalance: 1000 });
  const sch = await call('post', '/reports/schedule', { schedule_name: 'APITEST ' + stamp, template_name: 'TRIAL_BALANCE', report_type: 'TRIAL', details: [{ slno: 1, description: 'x', headcode: 'L1004', sign: '+', groupid: 1, side: 'L', lineno: 1 }] });
  const [s] = await db('select id from report_schedule_header order by id desc limit 1').catch(() => [{}]);
  if (s?.id) { await call('get', `/reports/schedule/${s.id}`); await call('post', '/reports/schedule/execute', { id: s.id, scheduleId: s.id, date: D, fromDate: '2026-04-01', toDate: D }); }
  await call('post', '/utilities/loan/entry', { loanType: 'RLN', memberNo: '990042521', loanAmount: 1000, rate: 10, noOfInstal: 10, instalAmt: 100, paymentDate: D, loanDate: D, date: D, purpose: 'API' });
  await call('post', '/utilities/fd-rd-sb/entry', { entryType: 'RD', memberNo: M, transDate: D, transType: 'CR', amount: 100, accountNumber: 1 });
  const pv = await call('post', '/utilities/payment-voucher', { memberNo: M, rows: [{ code: 'L1004', amount: 50, narration: 'api' }], paymentType: 'CASH', date: D });
  if (pv.d?.voucherNo) await call('post', '/utilities/payment-voucher/save', { voucherNo: pv.d.voucherNo, modeOfPay: 'C' });
  await call('post', '/utilities/data-correction/orphaned-records?confirm=true&reason=API+test', ['members'], { want: '4xx', note: 'correction switched off' });
  await call('post', '/utilities/data-correction/balance-discrepancies?confirm=true&reason=API+test', ['members'], { want: '4xx', note: 'correction switched off' });

  // interest, month end, group insurance, dividend
  const fy = { fromDate: '2026-04-01', toDate: D, interestRate: 4, accountType: 'CD', memberNo: M, narration: 'API test', accountHead: 'L1004', expenseHeadCode: 'E1001' };
  await call('post', '/interest/validate-parameters', fy);
  await call('post', '/interest/preview-calculation', fy, { timeout: 300000 });
  await call('post', '/interest/preview-yearly-fund', fy, { timeout: 300000 });
  await call('post', '/interest/update-saving-interest', fy, { timeout: 300000 });
  await call('post', '/interest/process-yearly-fund', fy, { timeout: 300000 });
  await call('post', '/interest/reverse-run', { runId: 1, confirm: true, reason: 'API test' });
  await call('post', '/loans/month-end/snapshot', { month: 7, year: 2026 }, { timeout: 300000 });
  await call('post', '/group-insurance/preview', { yearcode: 1, lumpSum: 10000, postingDate: D, limit: 5, offset: 0 }, { timeout: 300000 });
  await call('post', '/group-insurance/post', { yearcode: 1, lumpSum: 10000, postingDate: D }, { timeout: 300000 });
  await call('post', '/dividend/share-snapshot', { month: 7, year: 2026 }, { timeout: 300000 });
  await call('post', '/dividend/calculation/commit', { yearcode: 1, dividendRate: 8 }, { timeout: 300000 });
  await call('post', '/dividend/credit/commit', { yearcode: 1 }, { timeout: 300000 });
});
