// Backups and log policy. All files land in the sandbox folder of the test server.
const path = require('path');
const { run } = require('./scen');
const SBX = path.join(__dirname, 'results', 'sbx', 'backups').replace(/\\/g, '/');
run('ops', async ({ call, check }) => {
  await call('post', '/backup/validate-destination', { destinationPath: SBX });
  await call('post', '/backup/create', { destinationPath: SBX, customName: 'apitest_custom' }, { timeout: 600000 });
  await call('get', '/backup/list');
  await call('post', '/backup/cleanup', { backupPath: SBX, retentionDays: 3650 });
  const c = await call('post', '/admin/backup/create', { backupName: 'apitest_admin_bk' }, { timeout: 600000 });
  const l = await call('get', '/admin/backup/list');
  const files = l.d?.backups || l.d?.files || l.d || [];
  const name = c.d?.filename || c.d?.fileName || files[0]?.filename || files[0]?.fileName;
  if (name) await call('get', `/admin/backup/verify/${encodeURIComponent(name)}`, undefined, { timeout: 300000 });
  await call('get', '/admin/backup/schedule');
  const s = await call('get', '/admin/backup/schedule');
  await call('put', '/admin/backup/schedule', { enabled: false });
  await call('post', '/admin/backup/schedule/run-now', {}, { timeout: 600000 });
  await call('post', '/admin/backup/restore', { filename: '../../../etc/passwd' }, { want: '4xx', note: 'path outside backup folder' });
  await call('get', `/admin/backup/${encodeURIComponent('..%2F..%2Fpackage.json')}`, undefined, { want: '4xx' });
  console.log('  backup name', name);
  require('fs').writeFileSync(path.join(__dirname, 'results', 'backup-name.txt'), String(name));

  const lp = await call('get', '/admin/log-policy');
  await call('put', '/admin/log-policy', {}, { want: '4xx', note: 'locked without PIN' });
  await call('post', '/admin/log-policy/unlock', { pin: '000000' }, { want: '4xx', note: 'wrong PIN' });
  await call('post', '/admin/log-policy/reset', {}, { want: '4xx', note: 'locked without PIN' });
  await call('post', '/admin/log-policy/run-cleanup', {});
});
