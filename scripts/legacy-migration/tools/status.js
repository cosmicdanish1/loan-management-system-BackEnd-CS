'use strict';
// READ ONLY. One-screen state of the migration: databases, Phase 2 progress, Day-End guard, running jobs, latest tracker.
//   node scripts/legacy-migration/tools/status.js
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const q = require('./pgq');
(async () => {
  const sql = spawnSync('sqlcmd', ['-S', '.' + String.fromCharCode(92) + 'SQLEXPRESS', '-E', '-d', 'master', '-h', '-1', '-W', '-Q', "SET NOCOUNT ON; SELECT state_desc FROM sys.databases WHERE name='EMP_Espat_Society_dan'"], { encoding: 'utf8' });
  console.log('Legacy MS SQL database state:', (sql.stdout || sql.stderr || '').trim() || 'unreachable');
  const one = async (t, s) => { try { console.log(t + ':', JSON.stringify((await q(s))[0] || {})); } catch (e) { console.log(t + ': ERR ' + e.message); } };
  await one('Members / open loans', `SELECT (SELECT count(*) FROM member_master) members, (SELECT count(*) FROM loan_master WHERE balance::numeric>0) open_loans, (SELECT count(DISTINCT mbno) FROM loan_master WHERE balance::numeric>0) members_with_open_loan`);
  await one('Phase 2 log', `SELECT count(*) FILTER (WHERE status='done') done, count(*) FILTER (WHERE status='failed') failed FROM legacy_replay_batch_log`);
  try { console.log('Phase 2 failures by reason:', JSON.stringify(await q(`SELECT left(error_message,70) reason, count(*) n FROM legacy_replay_batch_log WHERE status='failed' GROUP BY 1 ORDER BY 2 DESC LIMIT 5`))); } catch { /* none */ }
  try { console.log('Interest flags written by Phase 2:', JSON.stringify(await q(`SELECT substring(f from '(INTEREST_[A-Z_]+)') flag, count(*) n FROM legacy_replay_batch_log, jsonb_array_elements_text(flags) f WHERE f ~ 'INTEREST_' GROUP BY 1 ORDER BY 2 DESC`))); } catch { /* none */ }
  await one('Day-End working date (open day) and closed financial years', `SELECT (SELECT min(working_date)::date::text FROM getworkingdate WHERE dayend_flag='N') first_open_working_date, (SELECT count(*) FROM yearend WHERE closed_at IS NOT NULL) closed_years`);
  const ps = spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'run-phase2|bulk_ledger_replay|migrate-all|migrate-single|run-members|run-all' } | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.CommandLine.Substring(0,[Math]::Min(140,$_.CommandLine.Length)) }"], { encoding: 'utf8' });
  console.log('Migration jobs running now:', (ps.stdout || '').trim() || 'none');
  const t = fs.existsSync(q.REPORTS) ? fs.readdirSync(q.REPORTS).filter(f => /^migration-tracker-.*\.xlsx$/.test(f)).sort().pop() : null;
  if (t) {
    const XLSX = require(path.join(q.BACKEND, 'node_modules', 'xlsx'));
    const wb = XLSX.readFile(path.join(q.REPORTS, t));
    console.log(`\nLatest tracker ${t}, sheet Summary:`);
    for (const r of XLSX.utils.sheet_to_json(wb.Sheets['Summary'], { header: 1 })) if (r.length) console.log('  ' + r.join(' | '));
  } else console.log('No tracker workbook yet (run interest-classify.js then build-tracker.js).');
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
