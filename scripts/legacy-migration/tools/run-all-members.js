'use strict';
// ALL members, the whole pipeline, for the TEST database (about 2 to 3 hours). Run it DETACHED so it survives the session:
//   PowerShell:  Start-Process -FilePath node -ArgumentList "scripts/legacy-migration/tools/run-all-members.js reports/all-members-<date>.log" -WindowStyle Hidden
// Steps (each written to the log with a time stamp):
//   1 Phase 1 for every member, WITHOUT fundsmaster and member_balances (Modify Balance data stays untouched)
//   2 copy only the fundsmaster rows that exist in the old database but not in Postgres (never overwrites)
//   3 clear the old Phase 2 output (loan_repayment_ledger, loan_schedule_versions, loan_rb_schedule, loan_payment_flags, legacy_replay_batch_log)
//   4 Phase 2 replay for every member (resumable: finished members are skipped; the Day-End guard is lifted for this process by the script itself)
//   5 derive the CD/RD, shares and FRS balances from opening balance + ledger (derive-cd-balance.js)
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const q = require('./pgq');
const ms = require('./ms');
const BACKEND = q.BACKEND;
const LOG = path.resolve(process.argv[2] || path.join(q.REPORTS, `all-members-${new Date().toISOString().slice(0, 10)}.log`));
const fd = fs.openSync(LOG, 'a');
const note = m => fs.writeSync(fd, `\n=== ${new Date().toISOString()} ${m} ===\n`);
const run = (args, env) => spawnSync(process.execPath, args, { cwd: BACKEND, stdio: ['ignore', fd, fd], env: { ...process.env, ...env }, maxBuffer: 1 << 28 }).status;

(async () => {
  note('PHASE 1 start (all members, latest data, without fundsmaster and member_balances)');
  let code = run(['scripts/legacy-migration/migrate-all-members.js', '--execute'], { SKIP_BACKUP: '1', EXCLUDE_TABLES: 'fundsmaster,member_balances' });
  note(`PHASE 1 finished with exit ${code}`);
  if (code !== 0) process.exit(1);

  const have = new Set((await q('SELECT mbno::numeric::text AS m FROM fundsmaster')).map(r => r.m));
  const missing = ms('SELECT mbno FROM fundsmaster').map(r => String(r.mbno)).filter(m => !have.has(String(Number(m))));
  note(`fundsmaster: ${missing.length} legacy rows missing in Postgres, copying only those`);
  for (const m of missing) {
    if (run(['scripts/legacy-migration/migrate-single-member.js', m, '--tables=fundsmaster', '--execute'], { SKIP_BACKUP: '1' }) !== 0) fs.writeSync(fd, `fundsmaster copy FAILED for ${m}\n`);
  }

  for (const t of ['loan_repayment_ledger', 'loan_schedule_versions', 'loan_rb_schedule', 'loan_payment_flags', 'legacy_replay_batch_log']) {
    const r = await q(`WITH d AS (DELETE FROM ${t} RETURNING 1) SELECT count(*)::int n FROM d`);
    fs.writeSync(fd, `reset ${t}: ${r[0].n} old rows removed\n`);
  }
  note('PHASE 2 start (all members with loan data)');
  code = run(['scripts/legacy-migration/run-phase2.js'], { DRY_RUN: 'false', CONFIRM_LIVE_RUN: 'yes-i-mean-it' });
  note(`PHASE 2 finished with exit ${code}`);
  if (code !== 0) process.exit(1);

  note('RD/CD, shares and FRS derivation start');
  code = run(['scripts/legacy-migration/derive-cd-balance.js', '--execute']);
  note(`derivation finished with exit ${code}`);
  process.exit(code === 0 ? 0 : 1);
})().catch(e => { note('ERROR ' + e.message); process.exit(1); });
