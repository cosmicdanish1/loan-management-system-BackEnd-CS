const { run } = require('./scen');
const { req } = require('./lib');
run('users', async ({ call, stamp, check }) => {
  const u = { username: 'apitest_tmp' + stamp, password: 'Tmp#' + stamp + 'aB!', role: 'clerk', firstName: 'Tmp', lastName: 'User', email: `tmp${stamp}@example.test`, isActive: true };
  let r = await call('post', '/admin/users', u);
  const id = r.d?.id;
  if (!id) return;
  await call('post', '/admin/users', u, { want: '4xx', note: 'duplicate username' });
  await call('put', `/admin/users/${id}`, { firstName: 'Renamed' });
  await call('put', `/admin/users/${id}/role`, { role: 'officer' });
  await call('put', `/admin/users/${id}/password`, { newPassword: 'New#' + stamp + 'aB!' });
  const li = await req('post', '/auth/login', { body: { username: u.username, password: 'New#' + stamp + 'aB!' } });
  const old = await req('post', '/auth/login', { body: { username: u.username, password: u.password } });
  check('new password works after admin reset', li.status === 200, li.status);
  check('old password stops working after admin reset', old.status === 401, old.status);
  const tok = (li.data?.data || {}).accessToken, refresh = (li.data?.data || {}).refreshToken;
  r = await req('post', '/auth/refresh', { body: { refreshToken: refresh } });
  check('refresh token gives a new access token', r.status === 200, r.status);
  await call('put', `/admin/users/${id}/menu-rights`, { menuIds: [1, 2] });
  await call('post', `/admin/users/${id}/activities`, { activityType: 'LOGIN', description: 'api test' });
  await call('get', `/admin/users/${id}/activities`);
  await call('post', '/admin/users/active-sessions/terminate', { username: u.username });
  const after = await req('get', '/auth/me', { token: (r.data?.data || {}).accessToken || tok });
  check('terminated session stops working', after.status === 401, after.status);
  await call('put', `/admin/users/${id}`, { isActive: false });
  const dis = await req('post', '/auth/login', { body: { username: u.username, password: 'New#' + stamp + 'aB!' } });
  check('disabled user cannot log in', dis.status === 401, dis.status);
  await call('delete', `/admin/users/${id}`);
  await call('get', `/admin/users/${id}`, undefined, { want: 404 });

  // change own password (session user), then put it back
  const { USERS } = require('./lib');
  const v = USERS.victim;
  await call('post', '/auth/change-password', { username: v.username, currentPassword: v.password, newPassword: v.password + 'x' }, { user: 'victim' });
  const back = await req('post', '/auth/login', { body: { username: v.username, password: v.password + 'x' } });
  check('login with changed password', back.status === 200, back.status);
  await req('post', '/auth/change-password', { token: (back.data?.data || {}).accessToken, body: { username: v.username, currentPassword: v.password + 'x', newPassword: v.password } });
  await call('post', '/auth/change-password', { username: USERS.tester.username, currentPassword: 'x', newPassword: 'whatever123A!' }, { user: 'clerk', want: '4xx', note: "clerk changing another user's password" });
  await call('post', '/auth/register', { username: 'apitest_reg' + stamp, email: `reg${stamp}@example.test`, password: 'Reg#' + stamp + 'aB!', firstName: 'R', lastName: 'G', role: 'clerk' });
  await call('post', '/auth/heartbeat', {});
  await call('post', '/admin/users', { ...u, username: 'x' + stamp, email: `x${stamp}@example.test`, role: 'administrator' }, { user: 'clerk', want: 403 });

  const lv = await call('post', '/admin/roles/levels', { roleName: 'APITEST LEVEL ' + stamp });
  const levels = await call('get', '/admin/roles/levels');
  const lid = lv.d?.userlevelid ?? levels.d?.find?.((x) => x.userlevel?.includes(stamp))?.userlevelid;
  if (lid) await call('post', '/admin/roles/defaults', { userlevelid: lid, menuIds: [1] });
});
