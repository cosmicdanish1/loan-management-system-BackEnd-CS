// Day-end, date policy and financial year. Run last because they change the whole copy database.
const fs = require('fs');
const { run } = require('./scen');
const { req, USERS, BASE } = require('./lib');
run('final', async ({ call, db, check, d }) => {
  // demand import and posting for the current month
  let D = (await call('get', '/utilities/working-date')).d?.date;
  const M = '990042520';
  const form = new FormData(); form.append('file', new Blob([`MS.NO.,NAME,CD AMOUNT,AMOUNT\n${M},API,100,100\n`], { type: 'text/csv' }), 'demand.csv'); form.append('month', 'AUG'); form.append('year', '2026');
  const prev = await call('post', '/transactions/demand-generation/import-preview', form, { form: true });
  console.log('  preview row', JSON.stringify((prev.d?.data || prev.d?.rows || [])[0])?.slice(0, 250));
  await call('post', '/transactions/demand-generation/generate', { month: 'AUG', year: '2026', divisionRO: '1', memberNos: [M] }, { timeout: 300000 });

  // date policy
  await call('post', '/admin/day-end/date-policy/unlock', { password: USERS.tester.password, code: '' });
  await call('post', '/admin/day-end/date-policy/unlock', { password: 'wrong', code: '000000' }, { want: '4xx', note: 'wrong password' });
  const pol = await call('get', '/admin/day-end/date-policy');
  const w = pol.d?.windows?.find((x) => x.wired);
  await call('put', '/admin/day-end/date-policy', { changes: [{ windowKey: w.key, mode: 'SYSTEM' }] });
  await call('put', '/admin/day-end/date-policy', { changes: [{ windowKey: w.key, mode: w.mode }] });
  const exp = await req('get', '/admin/day-end/date-policy/export', { token: await require('./lib').login('tester') });
  const file = typeof exp.data?.data === 'string' ? exp.data.data : JSON.stringify(exp.data?.data ?? exp.data);
  await call('post', '/admin/day-end/date-policy/import/preview', { file });
  await call('post', '/admin/day-end/date-policy/import', { file });
  await call('post', '/admin/day-end/date-policy/lock', {});

  // day end
  await call('post', '/admin/day-end/initialize', { workingDate: D }, { want: '4xx', note: 'already initialised' });
  await call('post', '/admin/day-end/initiate', { processDate: D }, { want: '4xx', note: 'pending vouchers need confirmation' , timeout: 300000 });
  const run1 = await call('post', '/admin/day-end/initiate', { processDate: D, confirmPendingVouchers: true }, { timeout: 600000 });
  const after = (await call('get', '/utilities/working-date')).d?.date;
  check('working date moves forward after day end', after > D, `${D} -> ${after}`);
  const procs = await call('get', '/admin/day-end/processes');
  const pid = (procs.d?.processes || procs.d?.data || [])[0]?.id;
  if (pid) for (const u of [`/admin/day-end/processes/${pid}`, `/admin/day-end/processes/${pid}/summary`, `/admin/day-end/processes/${pid}/interest-calculations`]) await call('get', u);
  await call('get', `/admin/day-end/snapshot/${D}`);
  await call('delete', '/admin/day-end/working-date');
  await call('post', '/admin/day-end/initialize', { workingDate: after || D });

  // financial year
  const list = await call('get', '/admin/financial-year/list');
  const fy = await call('post', '/admin/financial-year/create', { startDate: '2028-04-01', endDate: '2029-03-31' });
  await call('post', '/admin/financial-year/create', { startDate: '2028-06-01', endDate: '2029-01-31' }, { want: '4xx', note: 'overlapping year' });
  if (fy.d?.yearCode) await call('delete', `/admin/financial-year/${fy.d.yearCode}?force=false`);
  await call('post', '/admin/financial-year/balance-transfer', {});
  await call('post', '/admin/financial-year/pl-year-end-process', { yearCode: 1 }, { timeout: 600000 });
  await call('post', '/admin/financial-year/close-year', { yearCode: 1 }, { timeout: 600000 });
  await call('post', '/admin/financial-year/transfer-entries', { yearCode: 1 }, { want: '4xx', note: 'closed year cannot be transferred again', timeout: 600000 });
});
