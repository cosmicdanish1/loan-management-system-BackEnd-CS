// Member-app routes that need a member with a loan.
const { run } = require('./scen');
const { req } = require('./lib');
run('mobile2', async ({ call, check, db }) => {
  const mb = '610029800', device = 'apitest-device-02';
  const r = await call('post', `/admin/mobile/members/${mb}/activation-code`, { reason: 'API test' });
  const a = await call('post', '/mobile/auth/activate', { mbno: mb, code: r.d?.code, deviceId: device }, { user: 'none' });
  const done = await call('post', '/mobile/auth/activate/complete', { ticket: a.d?.ticket, mpin: '482915', deviceId: device, platform: 'android', consent: { termsVersion: a.d?.termsVersion || 1, privacyVersion: a.d?.privacyVersion || 1 } }, { user: 'none' });
  const t = done.d?.accessToken;
  if (!t) return;
  const h = async (m, u, body, want = 2) => { const x = await req(m, u, { token: t, body }); check(`${m.toUpperCase()} ${u.replace(/\d{6,}/g, (n) => n)} (member app) -> ${want}xx`, Math.floor(x.status / 100) === want, `${x.status} ${x.data?.message}`); return x; };
  const list = await h('get', '/mobile/loans');
  const loans = list.data?.data?.loans || list.data?.data?.active || list.data?.data || [];
  const l = Array.isArray(loans) ? loans[0] : null;
  const [row] = await db('select loantype, loancaseno from loan_master where mbno=$1 and balance>0 limit 1', [mb]);
  const type = l?.loanType || l?.type || row.loantype, no = l?.caseNo || l?.loanCaseNo || row.loancaseno;
  await h('get', `/mobile/loans/${type}/${no}`);
  await h('get', `/mobile/loans/${type}/${no}/schedule`);
  await h('get', `/mobile/loans/${type}/${no}/payments?limit=5`);
  const devs = await h('get', '/mobile/auth/devices');
  const dev = (devs.data?.data?.devices || devs.data?.data || [])[0];
  await h('post', '/mobile/auth/deactivate', { deviceId: device });
  if (dev?.id) await call('delete', `/mobile/auth/devices/${dev.id}`, undefined, { user: 'none', want: '4xx', note: 'no member session' });
});
