// One-command re-check of every bug this run found. PASS means the bug is still there.
const { req, login, msg } = require('./lib');
const show = (bug, r, still) => console.log(still ? 'REPRODUCED' : 'not seen  ', bug, '->', r.status, msg(r).slice(0, 110));
(async () => {
  const t = await login('tester');
  const call = (m, u, body) => req(m, u, { token: t, body });
  let r = await call('get', '/admin/mobile/audit?limit=50&offset=0'); show('mobile security audit rejects limit/offset', r, r.status === 400);
  r = await call('get', '/members/find/000000000'); show('find unknown member returns 200 null', r, r.status === 200 && r.data.data === null);
  r = await call('get', '/utilities/financial-year/current'); show('financial-year/current wrapped twice', r, r.data?.data?.success === true);
  for (const [u, b] of [['/reports/passbook-reset', { memberNo: 5 }], ['/reports/passbook-update-tracking', { memberNo: 5, accountType: 5, lastLedgerId: 1, lastLineNo: 1 }], ['/transactions/short-recovery/adjust', { demandId: 'a', reason: 5, amount: 1 }], ['/transactions/demand-generation/import-process', { month: 99, year: 'x', data: 'abc' }], ['/backup/create', { destinationPath: 12345 }], ['/utilities/fd-interest/post', { accountNumber: 1, interestAmount: 10 }]]) {
    r = await call('post', u, b); show('500 on ' + u, r, r.status === 500);
  }
  r = await call('post', '/reports/schedule', {}); show('schedule failure returned as 201', r, r.status === 201 && r.data?.data?.success === false);
  const list = await call('get', '/admin/financial-year/list');
  const last = list.data.data[0];
  const day = (iso) => new Date(new Date(iso).getTime() + 19800000).toISOString().slice(0, 10); // IST calendar day
  const end = day(last.endDate), next = new Date(end + 'T00:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
  const start = next.toISOString().slice(0, 10), to = (Number(start.slice(0, 4)) + 1) + '-03-31';
  r = await call('post', '/admin/financial-year/create', { startDate: start, endDate: to }); show(`FY ${last.yearCode} ends ${end}; correct start ${start} refused`, r, r.status === 400);
  if (r.status < 300) await call('delete', `/admin/financial-year/${r.data.data.yearCode}?force=false`);
})();
