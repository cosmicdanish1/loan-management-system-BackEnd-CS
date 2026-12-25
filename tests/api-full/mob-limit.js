const { req, login, msg } = require('./lib');
(async () => {
  const admin = await login('tester');
  const mb = '610029800', deviceId = 'apitest-device-03';
  const code = (await req('post', `/admin/mobile/members/${mb}/activation-code`, { token: admin, body: {} })).data.data.code;
  const a = (await req('post', '/mobile/auth/activate', { body: { mbno: mb, code, deviceId } })).data.data;
  const t = (await req('post', '/mobile/auth/activate/complete', { body: { ticket: a.ticket, mpin: '482915', deviceId, consent: { termsVersion: a.termsVersion || 1, privacyVersion: a.privacyVersion || 1 } } })).data.data.accessToken;
  const loans = ['ALN/20596'];
  for (const u of [`/mobile/loans/${loans[0]}/payments`, `/mobile/loans/${loans[0]}/payments?limit=5`, `/mobile/loans/${loans[0]}/payments?offset=0`, '/mobile/ledger?limit=5', '/mobile/ledger?offset=0', '/mobile/ledger?page=1', '/mobile/notices?limit=5', '/mobile/calendar?year=2026&month=8']) {
    const r = await req('get', u, { token: t }); console.log(r.status, u, r.status < 300 ? '' : msg(r));
  }
})();
