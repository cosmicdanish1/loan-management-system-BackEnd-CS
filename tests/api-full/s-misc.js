const { run } = require('./scen');
const { req, USERS } = require('./lib');
run('misc', async ({ call, db, check, stamp, d }) => {
  const D = (await call('get', '/utilities/working-date')).d?.date;
  const M = '990042520';
  // notices and calendar
  let r = await call('post', '/dashboard-notices', { title: 'APITEST notice', message: 'api test', type: 'info' });
  const nid = r.d?.id;
  if (nid) {
    await call('put', `/dashboard-notices/${nid}/visibility`, { isPrivate: true });
    await call('put', '/dashboard-notices/reorder', { orderedIds: [nid] });
    await call('put', `/dashboard-notices/${nid}/visibility`, { isPrivate: false }, { user: 'clerk', want: '4xx', note: "clerk changing someone else's notice" });
    await call('delete', `/dashboard-notices/${nid}`, undefined, { user: 'clerk', want: '4xx', note: "clerk deleting someone else's notice" });
    await call('delete', `/dashboard-notices/${nid}`);
  }
  r = await call('post', '/society-calendar', { title: 'APITEST event', startDate: '2026-12-28', endDate: '2026-12-28', type: 'event', message: 'x', audience: 'staff' });
  if (r.d?.id) { await call('put', `/society-calendar/${r.d.id}`, { title: 'APITEST event upd', startDate: '2026-12-29', endDate: '2026-12-29', type: 'event', message: 'y', audience: 'staff' }); await call('delete', `/society-calendar/${r.d.id}`); }

  // preferences, onboarding, notification centre, easter egg, report order
  await call('patch', '/utilities/preferences', { fontScale: 1.1 });
  await call('patch', '/utilities/preferences', { fontScale: 1 });
  await call('post', '/onboarding/checklist', { item: 'apitest' });
  await call('post', '/onboarding/event', { event: 'started', step: 'welcome' });
  await call('post', '/onboarding/step', { step: 'welcome' });
  await call('put', '/onboarding/preference', { mode: 'off' });
  await call('post', '/onboarding/complete', { version: '1' });
  await call('post', '/onboarding/whats-new/seen', { version: '1.0.0' });
  await call('put', '/onboarding/terms', { version: 'apitest-' + stamp, text: 'API test terms' });
  await call('post', '/onboarding/terms/accept', { version: 'apitest-' + stamp });
  const st = await call('get', '/onboarding/status');
  await call('put', '/onboarding/global-mode', { mode: 'off' });
  await call('post', '/notification-centre/sync', {});
  r = await call('get', '/notification-centre/list');
  const item = (r.d?.items || r.d?.rows || r.d || [])[0];
  if (item?.id) { await call('post', `/notification-centre/${item.id}/read`, {}); await call('post', `/notification-centre/${item.id}/unread`, {}); }
  await call('post', '/notification-centre/read-all', {});
  await call('post', '/easter-eggs/found', { egg: 'konami' });
  r = await call('get', '/report-head-order');
  const codes = (r.d?.codes || r.d || []).slice?.(0, 3).map((x) => x.code || x) ;
  await call('put', '/report-head-order', { codes: codes?.length ? codes : ['L1001', 'L1004'] });
  await call('post', '/report-head-order/reset', {});

  // analytics
  const sid = 'apitest-' + stamp;
  await call('post', '/analytics/session/start', { session_id: sid });
  await call('post', '/analytics/track/session', { session_id: sid + 'b' });
  await call('post', '/analytics/page/visit', { session_id: sid, page_name: 'ApiTest' });
  await call('post', '/analytics/page/end', { session_id: sid, page_name: 'ApiTest', duration_seconds: 1 });
  await call('post', '/analytics/feature/usage', { session_id: sid, feature_name: 'apitest', action_type: 'click' });
  r = await call('post', '/analytics/error/track', { session_id: sid, error_message: 'api test error', error_id: sid });
  await call('post', '/analytics/track/error', { session_id: sid, error_message: 'api test error 2' });
  await call('post', '/analytics/error/resolve', { error_id: sid, resolved_by: 'api' });
  await call('post', '/analytics/session/end', { session_id: sid });
  await call('put', '/analytics/config', { config_key: 'data_retention_days', config_value: '90' });
  await call('put', '/analytics/settings', { analytics_enabled: true });
  await call('post', '/client-logs', { entries: [{ level: 'info', message: 'api test', timestamp: new Date().toISOString() }] });

  // notifications (all outbound channels are blank and blocked on this test server)
  r = await call('post', '/notifications/queue-manual', { memberNo: M, channel: 'SMS', recipient: '9000000000', message: 'API test queue', purpose: 'MANUAL' });
  const list = await db('select id from notification_logs order by id desc limit 1');
  const id = list[0]?.id;
  if (id) await call('post', `/notifications/send-one/${id}`, { channel: 'SMS' });
  await call('post', '/notifications/send-manual', { memberNo: M, channel: 'SMS', recipient: '9000000000', message: 'API test send' });
  await call('post', '/notifications/queue-transaction-alert', { memberNo: M, transactionType: 'DEPOSIT', amount: 10, channel: 'SMS', recipient: '9000000000' });
  const ids = (await db('select id from notification_logs order by id desc limit 2')).map((x) => x.id);
  await call('post', '/notifications/send-batch', { ids });
  await call('post', '/notifications/cancel-batch', { ids });
  await call('post', '/notifications/trigger-emi-check', {});
  await call('post', '/notifications/trigger-maturity-check', {});

  // alert settings, support, AI assistant
  r = await call('get', '/alert-settings');
  const keys = JSON.stringify(r.d).match(/"key":"([^"]+)"/g)?.map((x) => x.slice(7, -1)) || [];
  const groups = JSON.stringify(r.d).match(/"group":"([^"]+)"/g)?.map((x) => x.slice(9, -1)) || [];
  if (keys[0]) await call('put', `/alert-settings/${encodeURIComponent(keys[0])}`, { enabled: false });
  if (groups[0]) await call('put', `/alert-settings/group/${encodeURIComponent(groups[0])}`, { enabled: false });
  await call('post', '/alert-settings/online/post', {});
  r = await call('post', '/support-queries', { subject: 'API test query', description: 'Created by the automated API test on the test copy.' });
  if (r.d?.id) { await call('get', `/support-queries/${r.d.id}`); await call('get', `/support-queries/${r.d.id}/history`); await call('post', `/support-queries/${r.d.id}/retry`, {}); }
  await call('post', '/support-public', { clientRef: 'apitest-' + stamp, reporterName: 'API Test', contact: '9000000000', situation: 'cannot_login', description: 'API test from the isolated server' });
  r = await call('post', '/ai-chat/kova/chats/note', { question: 'api test q', answer: 'api test a' });
  const chat = r.d?.chatId ?? r.d?.id;
  if (chat) { await call('patch', `/ai-chat/kova/chats/${chat}`, { title: 'apitest' }); await call('get', `/ai-chat/kova/chats/${chat}`); await call('get', `/ai-chat/kova/export/${chat}?format=csv`); await call('delete', `/ai-chat/kova/chats/${chat}`); }
  await call('patch', '/ai-chat/kova/history-days', { days: 30 });
  await call('patch', '/ai-chat/kova/backup-conversations', { on: false });
  await call('post', '/ai-chat/kova/load/enabled', { on: false });
  await call('post', '/ai-chat/kova/setup/engine/cancel', {});
  await call('post', '/ai-chat/kova/setup/import/cancel', {});
  await call('post', '/ai-chat/kova/setup/pull/cancel', {});

  // calculators
  const c = { loanAmount: 100000, annualRate: 10, installments: 12, applicationDate: D, principal: 100000, rate: 10, amount: 100000, months: 12, tenureMonths: 12, monthlyAmount: 1000, monthlyRd: 1000, date: D, fromDate: '2026-04-01', toDate: D, closureDate: D, dueDate: '2026-07-01', balance: 10000, dividendRate: 10, shareAmount: 10000, basicPay: 60000, grossSalary: 90000 };
  await call('post', '/society-calculator/loan-emi', { loanAmount: 100000, annualRate: 10, installments: 12, applicationDate: D });
  for (const k of ['closure', 'penalty', 'sb-interest', 'fd-interest', 'rd-interest', 'eligibility', 'loan-against-rd', 'consolidation', 'reagreement', 'dividend', 'insurance', 'saakh']) await call('post', `/society-calculator/${k}`, c);

  // reports (POST)
  const range = { fromDate: '2026-04-01', toDate: D, from_date: '2026-04-01', to_date: D };
  const reports = [
    ['cashbook/daily', { date: D }], ['cashbook2/daily', { date: D }], ['cashbook/monthly', { month: '08', year: 2026 }], ['ledger/detail', { head_code: 'L1004', from_date: '2026-08-01', to_date: D, limit: 10, offset: 0 }],
    ['bank/ledger', { bank_head_code: 'A1005', from_date: '2026-08-01', to_date: D, limit: 10, offset: 0 }], ['member/statement', { memberNo: M, ...{ fromDate: range.fromDate, toDate: D } }], ['member/balance-range', { fromAccountNo: M, toAccountNo: M, fromMemberNo: M, toMemberNo: M }],
    ['jotting', { date: D, fromDate: '2026-08-01', toDate: D, headCode: 'L1004' }], ['defaulters', { minBalance: 0 }], ['loans/new-disbursed', { fromDate: '2026-08-01', toDate: D }], ['member/loan-ledger', { memberNo: '990042520', fromDate: '2026-04-01', toDate: D }],
    ['loans/interest-statement', { memberNo: M, fromDate: '2026-04-01', toDate: D }], ['interest-certificate', { memberNo: M, fromDate: '2026-04-01', toDate: D, year: 2026 }], ['rd/statement', { memberNo: M, fromDate: '2026-04-01', toDate: D }], ['saving/statement', { memberNo: M, fromDate: '2026-04-01', toDate: D }],
    ['deposit/maturity', { fromDate: '2026-04-01', toDate: D }], ['passbook-update-tracking', { memberNo: M, accountType: 'CD', lastLedgerId: 1, lastLineNo: 1 }], ['passbook-reset', { memberNo: M, accountType: 'CD' }], ['schedule', { name: 'APITEST schedule', scheduleName: 'APITEST', templateName: 'TRIAL_BALANCE', reportType: 'TRIAL', heads: [] }], ['schedule/execute', { type: 'TRIAL', reportType: 'TRIAL', date: D, fromDate: '2026-04-01', toDate: D }],
  ];
  for (const [u, body] of reports) await call('post', `/reports/${u}`, body);

  // utilities
  r = await call('get', '/utilities/head-master');
  await call('post', '/utilities/head-master', { code: 'L9' + stamp.slice(-3), parentCode: 'L1000', headName: 'APITEST HEAD ' + stamp, headType: 'OTH', interest: 'N', pflag: 'L', opBal: 0 });
  await call('delete', `/utilities/head-master/L9${stamp.slice(-3)}`);
  await call('post', '/utilities/head-master/rebuild-tree', {});
  await call('post', '/utilities/statement/generate', { memberId: Number(M), fromDate: '2026-04-01', toDate: D });
  r = await call('get', '/utilities/business-rules');
  if (r.d) await call('post', '/utilities/business-rules', Array.isArray(r.d) ? r.d[0] : r.d);
  r = await call('get', '/utilities/demand-print-order');
  await call('post', '/utilities/demand-print-order', { rows: (r.d?.rows || r.d || []).slice?.(0, 50) || [] });
  r = await call('get', '/utilities/deposit-loan-slabs?type=FD');
  await call('post', '/utilities/deposit-loan-slabs', { rows: [], type: 'RD' });
  r = await call('get', '/utilities/head-opening-balance?yearcode=1');
  await call('post', '/utilities/head-opening-balance', { yearcode: 1, balances: [{ headCode: 'L1001', closingBal: 0 }] });
  await call('post', '/utilities/head-opening-balance/apply/1', {});
  await call('patch', '/utilities/system-settings/apitest_key', { value: '1' });
  const rows = [{ code: 'L1004', amount: 50, narration: 'api' }];
  await call('post', '/utilities/receipt', { memberNo: M, rows, date: D, receiptDate: D, modeOfPay: 'C', paymentMode: 'cash' });
  await call('post', '/utilities/receipt-voucher', { memberNo: M, rows, date: D, voucherDate: D, modeOfPay: 'C', paymentMode: 'cash' });
  const pv = await call('post', '/utilities/payment-voucher', { memberNo: M, rows, paymentType: 'CASH', date: D, voucherDate: D });
  const pvNo = pv.d?.voucherNo;
  if (pvNo) { await call('get', `/utilities/payment-voucher/${pvNo}`); await call('post', '/utilities/payment-voucher/save', { voucherNo: pvNo, modeOfPay: 'CASH' }); }
  await call('post', '/utilities/loan/entry', { loanType: 'RLN', memberNo: M, amount: 1000, loanAmount: 1000, noOfInstallments: 10, rate: 10, date: D, paymentDate: D });
  await call('post', '/utilities/fd-rd-sb/entry', { entryType: 'RD', memberNo: M, amount: 100, date: D, accountNumber: 1 });
  await call('post', '/utilities/saving/transaction', { memberNo: M, transType: 'CR', amount: 10 }, { want: '4xx', note: 'savings not enabled' });
  for (const u of ['auto-fix', 'orphaned-records', 'balance-discrepancies', 'fix-integrity', 'recalculate-balances']) await call('post', `/utilities/data-correction/${u}?confirm=true&reason=API+test`, {});
  await call('post', '/utilities/data-correction/remove-duplicates?confirm=true&reason=API+test', { recordType: 'members', keepStrategy: 'first' });
  await call('post', '/utilities/dividend/pay', { memberNo: M, totalAmount: 1 }, { want: '4xx', note: 'no dividend declared' });
  await call('post', '/deposits/calculate-interest', { asOfDate: D });
  await call('post', `/deposits/members/${M}/share-certificate`, { shareAmount: 100 });
});
