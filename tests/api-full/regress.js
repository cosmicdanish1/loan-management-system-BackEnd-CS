// Re-checks the fixes made on 22 Aug 2026.
const { req, login, msg } = require('./lib');
const d = (r) => r.data?.data ?? r.data;
const line = (name, ok, extra) => console.log(ok ? 'PASS' : 'FAIL', name, extra ?? '');
(async () => {
  const t = await login('tester');
  const v = await login('victim', true);
  const a = await req('get', '/auth/me', { token: v });
  await req('post', '/auth/logout', { token: v });
  const b = await req('get', '/auth/me', { token: v });
  line('logout revokes token', a.status === 200 && b.status === 401, `${a.status} -> ${b.status}`);
  let r = await req('get', '/members?limit=1'); line('members list needs login', r.status === 401, r.status);
  r = await req('get', '/members/find/000000000', { token: t }); line('find unknown member -> 404', r.status === 404, `${r.status} ${JSON.stringify(d(r))}`);
  r = await req('post', '/members/save-member', { token: t, body: { mbno: '999999995', f_name: 'Ghost', l_name: 'Nomember', sex: 'M', isactive: 'Y', officeno: 1, wingno: '1' } });
  line('update of unknown member rejected', r.status === 404, `${r.status} ${msg(r)} ${JSON.stringify(d(r)).slice(0, 100)}`);
  r = await req('get', '/members/610029800', { token: t }); line('GET /members/{mbno} works', r.status === 200, r.status);
  r = await req('delete', '/members/610029800', { token: t }); line('delete member with loans blocked', r.status === 409 || r.status === 400, `${r.status} ${msg(r)}`);
  for (const u of ['/admin/day-end/processes', '/admin/users/activities', '/admin/users/1/login-history']) { r = await req('get', u, { token: t }); line('no-query pagination ' + u, r.status === 200, r.status); }
  r = await req('get', '/admin/deposit-loan-slabs', { token: t }); line('deposit-loan-slabs returns rows', r.status === 200 && d(r)?.length > 0, `${r.status} rows=${d(r)?.length}`);
  r = await req('get', '/utilities/financial-year/current', { token: t }); line('financial-year/current single envelope', r.status === 200 && d(r)?.success === undefined, `${r.status} ${JSON.stringify(d(r)).slice(0, 80)}`);
  r = await req('post', '/utilities/head-master', { token: t, body: { code: 'Z999' } }); line('business rejection is 4xx', r.status >= 400 && r.status < 500, `${r.status} ${msg(r)}`);
  r = await req('post', '/auth/change-password', { token: t, body: {} }); line('change-password empty body 4xx', r.status === 400, r.status);
  const cert = { templateName: 'APITEST cert', accountType: 'APITEST', isDefault: false, fields: [{ label: 'n', dataKey: 'n', rowPos: 1, colPos: 1 }] };
  r = await req('post', '/admin/certificate-templates', { token: t, body: cert }); line('certificate template create', r.status === 201, `${r.status} ${msg(r)}`);
  r = await req('post', '/admin/config/interest-rates', { token: t, body: { name: 'APITEST rate', type: 'savings', rate: 4, effectiveFrom: '2026-04-01' } }); line('interest rate create', r.status === 201, `${r.status} ${msg(r)}`);
})();
