// Remaining write routes that can legitimately succeed.
const { run } = require('./scen');
const { req, login, USERS } = require('./lib');
run('fill', async ({ call, db, check, d }) => {
  const D = (await call('get', '/utilities/working-date')).d?.date;
  const M = '990042520';
  const li = await call('post', '/auth/login', { username: USERS.clerk.username, password: USERS.clerk.password }, { user: 'none' });
  await call('post', '/auth/refresh', { refreshToken: li.d?.refreshToken }, { user: 'none' });
  await req('post', '/auth/logout', { token: li.d?.accessToken });
  const li2 = await req('post', '/auth/login', { body: { username: USERS.clerk.username, password: USERS.clerk.password } });
  const lo = await req('post', '/auth/logout', { token: li2.data.data.accessToken });
  check('logout then token is refused', lo.status === 200 && (await req('get', '/auth/me', { token: li2.data.data.accessToken })).status === 401);
  await call('post', '/auth/logout', undefined, { user: 'clerk' });

  const br = await call('get', '/admin/config/business-rules');
  await call('post', '/admin/config/business-rules/bulk', { rules: { RULE_LOAN_R_INSTALLMENTS: br.d.RULE_LOAN_R_INSTALLMENTS } });
  await call('post', '/loans/month-end/snapshot', { month: Number(D.slice(5, 7)), year: 2026 }, { timeout: 300000 });
  const sr = await call('get', '/transactions/short-recovery?month=AUG&year=2026');
  if (sr.d?.[0]) await call('post', '/transactions/short-recovery/adjust', { demandId: sr.d[0].id, reason: 'API test', amount: 1 });
  const nc = await call('get', '/notification-centre/list?limit=3');
  const n = nc.d?.data?.rows?.[0] || nc.d?.rows?.[0];
  if (n) { await call('post', `/notification-centre/${n.id}/read`, {}); await call('post', `/notification-centre/${n.id}/unread`, {}); }
  const al = await call('get', '/alert-settings');
  await call('put', `/alert-settings/group/${al.d.groups[0].id}`, { enabled: true });

  const exp = await call('get', '/admin/day-end/date-policy/export');
  await call('post', '/admin/day-end/date-policy/unlock', { password: USERS.tester.password, code: '' });
  await call('post', '/admin/day-end/date-policy/import/preview', { file: exp.d });
  await call('post', '/admin/day-end/date-policy/import', { file: exp.d });
  await call('post', '/admin/day-end/date-policy/lock', {});

  await call('post', '/dividend/calculation/commit', { yearcode: 2, dividendRate: 10 }, { timeout: 600000 });
  await call('post', '/dividend/credit/commit', { yearcode: 2 }, { timeout: 600000 });
  await call('post', '/group-insurance/post', { yearcode: 2, lumpSum: 10000, postingDate: D }, { timeout: 600000 });
  const fy = await call('post', '/admin/financial-year/create', { startDate: '2028-03-31', endDate: '2029-03-31' }, { note: 'only start date the server accepts (see finding)' });
  if (fy.d?.yearCode) await call('delete', `/admin/financial-year/${fy.d.yearCode}?force=false`);

  // two-factor: forgot password and loan approver enrolment
  const crypto = require('crypto');
  const b32 = (s) => { let bits = ''; for (const c of s) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))); };
  const totp = (s) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac('sha1', b32(s)).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); };
  const next = async (s) => { const t = Math.floor(Date.now() / 30000); while (Math.floor(Date.now() / 30000) === t) await new Promise((r) => setTimeout(r, 500)); return totp(s); };
  await call('put', '/auth/2fa/approvers', { add: [210] });
  const lb = await call('post', '/auth/2fa/loan/enroll/begin', { password: USERS.tester.password });
  const ls = lb.d?.secret || lb.d?.manualKey?.replace(/\s/g, '') || /secret=([A-Z2-7]+)/.exec(JSON.stringify(lb.d))?.[1];
  if (ls) {
    await call('post', '/auth/2fa/loan/enroll/confirm', { code: totp(ls) });
    await call('post', '/auth/2fa/loan/disable', { password: USERS.tester.password, code: await next(ls) });
  }
  await call('put', '/auth/2fa/approvers', { remove: [210] });
  await call('put', '/auth/2fa/settings', { loginCode: true });
  const ch = await call('post', '/auth/login', { username: USERS.checker.username, password: USERS.checker.password }, { user: 'none' });
  const eb = await call('post', '/auth/2fa/enroll/begin', { password: USERS.checker.password }, { user: 'checker' });
  const cs = eb.d?.secret || eb.d?.manualKey?.replace(/\s/g, '') || /secret=([A-Z2-7]+)/.exec(JSON.stringify(eb.d))?.[1];
  if (cs) {
    await call('post', '/auth/2fa/enroll/confirm', { code: totp(cs) }, { user: 'checker' });
    const fv = await call('post', '/auth/2fa/forgot/verify', { username: USERS.checker.username, code: await next(cs) }, { user: 'none' });
    if (fv.d?.resetToken) {
      const np = 'Reset#' + Date.now().toString().slice(-6) + 'aB';
      await call('post', '/auth/2fa/forgot/reset', { resetToken: fv.d.resetToken, newPassword: np }, { user: 'none' });
      const j = JSON.parse(require('fs').readFileSync(__dirname + '/test-users.json')); j.checker.password = np; require('fs').writeFileSync(__dirname + '/test-users.json', JSON.stringify(j, null, 1)); USERS.checker.password = np;
    }
    await call('post', '/auth/2fa/admin/reset/207', { password: USERS.tester.password });
  }
  await call('put', '/auth/2fa/settings', { loginCode: false });

  // backup: restore the copy from its own backup, then delete the file
  const name = require('fs').readFileSync(__dirname + '/results/backup-name.txt', 'utf8');
  const [before] = await db('select count(*)::int n from member_master');
  await db("create table apitest_marker(x int)");
  await db('delete from dashboard_notices');
  const rs = await call('post', '/admin/backup/restore', { filename: name }, { timeout: 900000 });
  console.log('  restore reply', JSON.stringify(rs.d).slice(0, 200));
  const [afterR] = await db('select count(*)::int n from member_master');
  check('restore brings back the member count of the backup', afterR.n <= before.n && afterR.n > 7000, `${before.n} -> ${afterR.n}`);
  await call('delete', `/admin/backup/${encodeURIComponent(name)}`);
});
