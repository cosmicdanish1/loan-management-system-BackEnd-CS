// Creates the test-only users through the real API. Needs an existing admin: ADMIN_USER / ADMIN_PASS.
const { req, msg, USERS, login } = require('./lib');
(async () => {
  const a = await req('post', '/auth/login', { body: { username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS } });
  const token = (a.data?.data || a.data).accessToken;
  for (const [key, u] of Object.entries(USERS)) {
    const r = await req('post', '/admin/users', { token, body: { username: u.username, password: u.password, role: u.role, firstName: 'API', lastName: 'Test ' + key, email: `${u.username}@example.test` } });
    console.log(key, u.username, r.status, r.status >= 300 ? msg(r) : 'created id=' + (r.data?.data?.id ?? r.data?.id));
    try { await login(key, true); console.log('  login ok'); } catch (e) { console.log('  ' + e.message); }
  }
})();
