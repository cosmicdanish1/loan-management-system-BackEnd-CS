const { run } = require('./scen');
const { req, USERS } = require('./lib');
run('rest', async ({ call, db, check, stamp, d }) => {
  const D = (await call('get', '/utilities/working-date')).d?.date;
  const M = '990042520';
  // member RD (compulsory deposit) screens
  await call('post', `/rd/member-config/${M}/1`, { monthlyRdAmount: 500 });
  await call('post', `/rd/repayment/${M}/1`, { installmentMonth: 7, installmentYear: 2026, amount: 500, paidDate: D, narration: 'API' });
  await call('post', `/rd/balance/${M}/1/withdraw`, { amount: 100, asOfDate: D, narration: 'API' });
  await call('post', `/rd/closing/${M}/1/decision`, { decision: 'HOLD', reason: 'API test' });
  await call('post', `/rd/closing/${M}/1/decision/clear`, {});
  await call('post', `/rd/closing/${M}/1/close`, {}, { timeout: 120000 });
  await call('post', '/rd/closing/1/close-all', { overrides: [] }, { want: '4xx', note: 'whole-society close before the year ends (not run for real)' });

  // cash book and day book
  await call('post', '/cashbook/transaction', { transType: 'CR', transDate: D, memberCode: M, headCode: 'L1004', headName: 'CD', debit: 0, credit: 10, narration: 'API' });
  await call('post', '/daybook/calculate-interest', { memberCode: M, fromDate: '2026-04-01', toDate: D });
  await call('post', '/daybook/pay-interest', { memberCode: M, interestAmount: 1, paymentDate: D });

  // demand: generate, import preview (file), import process, ledger posting, list
  await call('post', '/transactions/demand-generation/generate', { month: 'September', year: '2026', divisionRO: '1', memberNos: [M] }, { timeout: 300000 });
  const form = new FormData(); form.append('file', new Blob([`mbno,amount\n${M},100\n`], { type: 'text/csv' }), 'demand.csv'); form.append('month', 'September'); form.append('year', '2026');
  await call('post', '/transactions/demand-generation/import-preview', form, { form: true });
  await call('post', '/transactions/demand-generation/import-process', { month: 'September', year: '2026', fileName: 'demand.csv', data: [{ mbno: M, amount: 100 }] });
  await call('post', '/transactions/ledger-posting/post', { month: 'September', year: '2026', head: 'L1004', totalAmount: 100, recordCount: 1 });
  await call('post', '/transactions/reports/demand-list/generate', { month: 'September', year: '2026' });

  // utilities money routes
  await call('post', '/utilities/balance-transfer', { fromAccount: M, toAccount: '990042521', amount: 10, transferDate: D, description: 'API test' });
  await call('post', '/utilities/fd-interest/post', { accountNumber: 1, interestAmount: 10 }, { want: '4xx', note: 'FD on hold' });
  await call('post', '/utilities/fd-interest/pay', { accountNumber: 1, interestAmount: 10 }, { want: '4xx' });
  await call('post', '/utilities/fd-receipt', { memberNo: M, depositAmount: 100 });
  await call('post', '/utilities/financial-year/transfer-entries', { yearCode: 1 });

  // legacy deposit and member routes
  await call('post', '/deposits/fixed-deposits', { memberId: Number(M), principalAmount: 1000, interestRate: 7, depositDate: D, tenureMonths: 12 });
  await call('post', '/deposits/recurring-deposits', { memberId: Number(M), monthlyInstallment: 100, interestRate: 7, startDate: D, tenureMonths: 12 });
  await call('post', '/members', { firstName: 'Api', lastName: 'Legacy', dateOfBirth: '1990-01-01', address: 'x', phoneNumber: '+919876500000' });
  await call('post', `/loans/early-closure/payroll-lag-refunds/889405`, { mbno: M, loantype: 'RLN', principal: 1, interest: 0, amount: 1, refundedOn: D, narration: 'API' }, { want: '4xx', note: 'nothing to refund' });
  await call('post', `/loans/early-closure/execute/889405`, { mbno: M, loantype: 'RLN' }, { want: '4xx', note: 'closure goes through hold and pass' });

  // AI assistant (no model on the test server)
  await call('post', '/ai-chat', { messages: [{ role: 'user', content: 'hello' }] });
  await call('post', '/ai-chat/stream', { messages: [{ role: 'user', content: 'hello' }] });
  await call('post', '/ai-chat/tools/ask', { question: 'how many members are there' });
  const fb = await call('post', '/ai-chat/kova/feedback', { question: 'apitest q', answer: 'apitest a', rating: 'down', value: -1 });
  const rv = await call('get', '/ai-chat/kova/feedback/review');
  const item = (rv.d?.rows || rv.d?.items || rv.d || [])[0];
  if (item?.id) { await call('post', `/ai-chat/kova/feedback/${item.id}/fix`, { answer: 'apitest corrected' }); }
  const cors = await call('get', '/ai-chat/kova/corrections');
  const c0 = (cors.d?.rows || cors.d?.items || cors.d || [])[0];
  if (c0?.id) await call('delete', `/ai-chat/kova/corrections/${c0.id}`);
  await call('post', '/ai-chat/kova/load/settings', {});
  await call('post', '/alert-settings/test/telegram', {});
});
