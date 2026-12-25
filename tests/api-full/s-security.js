// Two-factor, member mobile app, mobile control centre and staff phones.
const crypto = require('crypto');
const { run } = require('./scen');
const { req, USERS } = require('./lib');
const b32 = (s) => { let bits = ''; for (const c of s.replace(/=+$/, '').toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from((bits.match(/.{8}/g) || []).map((x) => parseInt(x, 2))); };
const totp = (secret, step = 0) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + step)); const h = crypto.createHmac('sha1', b32(secret)).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); };
const nextCode = async (secret) => { const s = Math.floor(Date.now() / 30000); while (Math.floor(Date.now() / 30000) === s) await new Promise((r) => setTimeout(r, 500)); return totp(secret); };
const secretOf = (d) => d?.secret || d?.manualKey?.replace(/\s/g, '') || /secret=([A-Z2-7]+)/.exec(JSON.stringify(d))?.[1];

run('security', async ({ call, db, check, stamp }) => {
  const v = USERS.victim;
  await call('put', '/auth/2fa/settings', { loginCode: true });
  let r = await call('post', '/auth/2fa/enroll/begin', { password: v.password }, { user: 'victim' });
  const secret = secretOf(r.d);
  if (secret) {
    await call('post', '/auth/2fa/enroll/confirm', { code: '000000' }, { user: 'victim', want: '4xx', note: 'wrong code' });
    r = await call('post', '/auth/2fa/enroll/confirm', { code: totp(secret) }, { user: 'victim' });
    const li = await req('post', '/auth/login', { body: { username: v.username, password: v.password } });
    const ch = (li.data?.data || {});
    const challenge = ch.challengeToken || ch.twofa?.challengeToken;
    check('login now asks for the code and gives no access token', !!challenge && !ch.accessToken, JSON.stringify(ch).slice(0, 150));
    if (challenge) {
      await call('post', '/auth/2fa/login/verify', { challengeToken: challenge, code: '111111' }, { user: 'none', want: '4xx', note: 'wrong login code' });
      const ver = await call('post', '/auth/2fa/login/verify', { challengeToken: challenge, code: await nextCode(secret) }, { user: 'none' });
      const tok = ver.d?.accessToken;
      if (tok) {
        const h = async (m, u, b) => { const x = await req(m, u, { token: tok, body: b }); check(`${m.toUpperCase()} ${u} (2FA session)`, x.status < 300, `${x.status} ${x.data?.message}`); return x; };
        await h('put', '/auth/2fa/prefs', { alwaysAsk: false });
        await h('post', '/auth/2fa/devices/forget', {});
        await h('post', '/auth/2fa/recovery/regenerate', { code: await nextCode(secret) });
        await h('post', '/auth/2fa/disable', { password: v.password, code: await nextCode(secret) });
      }
    }
  }
  await call('post', `/auth/2fa/admin/reset/209`, { password: USERS.tester.password }, { want: '2xx', note: 'admin reset of the test session user' });
  await call('post', `/auth/2fa/admin/unlock/209`, { password: USERS.tester.password });
  await call('put', `/auth/2fa/users/209/require`, { required: false });
  await call('put', '/auth/2fa/settings', { loginCode: false });
  r = await call('get', '/auth/2fa/settings');
  await call('put', '/auth/2fa/settings', { rememberDays: r.d?.settings?.rememberDays ?? 30 });
  r = await call('get', '/auth/2fa/guards');
  await call('put', '/auth/2fa/guards', { guards: {} });
  await call('put', '/auth/2fa/approvers', { add: [], remove: [] });
  await call('post', '/auth/2fa/loan/enroll/begin', { password: USERS.tester.password }, { want: '4xx', note: 'not an approver' });

  // member mobile app, for the mobile test member
  const mb = '990042505';
  const [m] = await db(`select to_char(dob,'YYYY-MM-DD') dob, coalesce(pan_no,'') pan, coalesce(phoneno,'') phone from member_master where mbno=$1`, [mb]);
  await call('post', '/mobile/auth/activation-request', { mbno: mb, dob: m.dob || '1990-01-01', panLast4: (m.pan || '0000').slice(-4), phoneLast4: (m.phone || '0000').slice(-4), deviceId: 'apitest-device-01' }, { user: 'none' });
  const reqs = await call('get', '/admin/mobile/activation-requests');
  const reqRow = (reqs.d?.rows || reqs.d?.requests || reqs.d || []).find?.((x) => String(x.mbno) === mb);
  if (reqRow) { await call('post', `/admin/mobile/activation-requests/${reqRow.id}/called-back`, { note: 'api' }); await call('post', `/admin/mobile/activation-requests/${reqRow.id}/approve`, { note: 'api' }); }
  await call('post', `/admin/mobile/members/${mb}/unblock`, { reason: 'API test' });
  r = await call('post', `/admin/mobile/members/${mb}/activation-code`, { reason: 'API test' });
  const code = r.d?.code || r.d?.activationCode;
  const device = 'apitest-device-01';
  let mt, refresh;
  if (code) {
    const a = await call('post', '/mobile/auth/activate', { mbno: mb, code, deviceId: device }, { user: 'none' });
    const done = await call('post', '/mobile/auth/activate/complete', { ticket: a.d?.ticket, mpin: '482915', deviceId: device, platform: 'android', model: 'API', termsVersion: a.d?.termsVersion, privacyVersion: a.d?.privacyVersion, consent: { termsVersion: a.d?.termsVersion || 1, privacyVersion: a.d?.privacyVersion || 1 } }, { user: 'none' });
    mt = done.d?.accessToken; refresh = done.d?.refreshToken;
    if (!mt) console.log('  activate reply', JSON.stringify(a.d).slice(0, 200), JSON.stringify(done.d).slice(0, 200));
  }
  const lg = await call('post', '/mobile/auth/login', { mbno: mb, mpin: '482915', deviceId: device }, { user: 'none' });
  mt = lg.d?.accessToken || mt; refresh = lg.d?.refreshToken || refresh;
  if (mt) {
    const h = async (method, u, body, want = 2) => { const x = await req(method, u, { token: mt, body }); check(`${method.toUpperCase()} ${u} (member app) -> ${want}xx`, Math.floor(x.status / 100) === want, `${x.status} ${x.data?.message}`); return x; };
    for (const u of ['/mobile/home', '/mobile/profile', '/mobile/accounts', '/mobile/loans', '/mobile/ledger?from=2026-04-01&to=2026-08-26', '/mobile/statements/ledger?from=2026-04-01&to=2026-08-26', '/mobile/notices', '/mobile/calendar/upcoming', '/mobile/calendar?year=2026&month=8', '/mobile/auth/devices']) await h('get', u);
    const others = await db('select loancaseno, loantype from loan_master where mbno<>$1 and balance>0 limit 1', [mb]);
    await h('get', `/mobile/loans/${others[0].loantype}/${others[0].loancaseno}`, undefined, 4); // another member's loan
    await h('get', '/members/610029800', undefined, 4); // member token must not reach staff routes
    await h('post', '/mobile/auth/step-up', { action: 'view', code: '482915' });
    const rf = await call('post', '/mobile/auth/refresh', { refreshToken: refresh, deviceId: device }, { user: 'none' });
    if (rf.d?.accessToken) mt = rf.d.accessToken;
    await h('post', '/mobile/auth/mpin/change', { oldMpin: '482915', newMpin: '593026' });
    const lg2 = await call('post', '/mobile/auth/login', { mbno: mb, mpin: '593026', deviceId: device }, { user: 'none' });
    mt = lg2.d?.accessToken || mt;
    const devs = await h('get', '/mobile/auth/devices');
    const dev = (devs.data?.data?.devices || devs.data?.data || [])[0];
    await h('post', '/mobile/auth/logout', { deviceId: device });
    const lg3 = await call('post', '/mobile/auth/login', { mbno: mb, mpin: '593026', deviceId: device }, { user: 'none' });
    mt = lg3.d?.accessToken || mt;
    if (dev?.id) await h('delete', `/mobile/auth/devices/${dev.id}`);
    const lg4 = await call('post', '/mobile/auth/login', { mbno: mb, mpin: '593026', deviceId: device }, { user: 'none', want: '4xx', note: 'login on a removed device' });
    await h('post', '/mobile/auth/deactivate', { deviceId: device }, lg4.ok ? 4 : 2);
  }
  for (const a of ['reset-mpin', 'sign-out-all', 'block', 'unlock', 'unblock']) await call('post', `/admin/mobile/members/${mb}/${a}`, { reason: 'API test' });
  await call('post', `/admin/mobile/members/${mb}/verify-app-code`, { code: '000000' });
  await call('post', '/admin/mobile/features/flags/calendar', { enabled: false });
  await call('post', '/admin/mobile/features/flags/calendar', { enabled: true });
  await call('post', '/admin/mobile/features/versions/android', { latestVersion: '0.1.0', minSupportedVersion: '0.1.0' });
  await call('post', '/admin/mobile/features/maintenance', { enabled: false });
  await call('post', '/admin/mobile/blocklist', { kind: 'IP', value: '203.0.113.9', reason: 'API test' });
  r = await call('get', '/admin/mobile/blocklist');
  const blk = (r.d?.rows || r.d?.blocked || r.d || []).find?.((x) => x.value === '203.0.113.9');
  if (blk) await call('post', `/admin/mobile/blocklist/${blk.id}/unblock`, { reason: 'API test' });

  // staff phones
  await call('post', '/staff-phones/certificate/request', { society: 'API Test', serverId: 'apitest-server-01' }, { timeout: 60000 });
  await call('get', '/staff-phones/certificate');
  await call('post', '/staff-phones/certificate/install', { certificate: 'junk' }, { want: '4xx', note: 'junk certificate' });
  r = await call('post', '/staff-phones/codes', { userId: 210 });
  const phones = await call('get', '/staff-phones');
  const ph = (phones.d?.rows || phones.d?.phones || phones.d || [])[0];
  if (ph?.id) { await call('post', `/staff-phones/${ph.id}/block`, { reason: 'x' }); await call('delete', `/staff-phones/${ph.id}`); }

  // licence and software update
  await call('post', '/license/activate', { key: 'AAAA-BBBB-CCCC-DDDD' }, { user: 'none', want: '4xx', note: 'invalid licence key' });
  const f = new FormData(); f.append('file', new Blob([Buffer.from('not a zip')]), 'junk.zip');
  await call('post', '/system-update/upload', f, { form: true, want: '4xx', note: 'corrupt update package' });
  await call('post', '/system-update/remote/download', {}, { want: '4xx', note: 'no update token' });
  await call('delete', '/system-update/pending');
});
