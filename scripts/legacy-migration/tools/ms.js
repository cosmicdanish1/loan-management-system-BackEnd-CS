'use strict';
// Read helper for the legacy SQL Server (.\SQLEXPRESS, database EMP_Espat_Society_dan, Windows login). Read only.
// Usage: const ms = require('./ms'); const rows = ms("SELECT MBNO FROM member_master WHERE MBNO=610030904");
// The statement gets FOR JSON PATH appended, so write a plain SELECT. The server name is built with String.fromCharCode(92)
// so that no shell ever has to escape the backslash.
const { spawnSync } = require('node:child_process');
module.exports = (sql, database = process.env.LEGACY_DB || 'EMP_Espat_Society_dan') => {
  const server = process.env.LEGACY_SERVER || ('.' + String.fromCharCode(92) + 'SQLEXPRESS');
  const r = spawnSync('sqlcmd', ['-S', server, '-d', database, '-E', '-b', '-y', '0', '-w', '65535', '-f', '65001', '-Q', 'SET NOCOUNT ON; ' + sql + ' FOR JSON PATH'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.replace(/\r?\n/g, '').replace(/^\uFEFF/, '') || '[]');
};
