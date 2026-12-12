'use strict';
// Phase 1 (13 member tables, no fundsmaster / member_balances) for each member of the list, clear their Phase 2 output, then Phase 2 for the list.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const BACKEND = process.env.BACKEND_DIR || require('node:path').resolve(__dirname, '..', '..', '..');
require(BACKEND + '/node_modules/dotenv').config({ path: BACKEND + '/.env' });
const { Client } = require(BACKEND + '/node_modules/pg');
const LIST = process.argv[2];
const members = fs.readFileSync(LIST, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
const TABLES = 'bank_cheq_master,demand_master,demand_masterdelete,frs,ledger,ledger_data,loan_balance_history,loan_master,loan_masterhistory,loan_pending,loan_product,member_master,membercategory';
const run = (args, env) => { const r = spawnSync(process.execPath, args, { cwd: BACKEND, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 28 }); return r; };
(async () => {
  for (const m of members) {
    const r = run(['scripts/legacy-migration/migrate-single-member.js', m, `--tables=${TABLES}`, '--execute'], { SKIP_BACKUP: '1' });
    console.log(`PHASE 1 ${m}: exit ${r.status}`);
    if (r.status !== 0) { console.log((r.stdout || '').slice(-600), (r.stderr || '').slice(-600)); process.exit(1); }
  }
  const c = new Client({ host: 'localhost', port: 5432, database: 'EMP_Espat_Society', user: 'postgres', password: process.env.DB_PASSWORD });
  await c.connect();
  for (const t of ['loan_repayment_ledger', 'loan_schedule_versions', 'loan_rb_schedule', 'loan_payment_flags', 'legacy_replay_batch_log']) {
    const x = await c.query(`DELETE FROM ${t} WHERE mbno::numeric = ANY($1::numeric[])`, [members]);
    console.log(`reset ${t}: ${x.rowCount}`);
  }
  await c.end();
  const p2 = run(['scripts/legacy-migration/run-phase2.js'], { MBNO_FILE: LIST, DRY_RUN: 'false', CONFIRM_LIVE_RUN: 'yes-i-mean-it' });
  fs.writeFileSync(LIST + '.phase2.log', (p2.stdout || '') + (p2.stderr || ''));
  console.log(`PHASE 2: exit ${p2.status}, log ${LIST}.phase2.log`);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
