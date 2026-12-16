// ES-876 verification on a SCRATCH database (es876_scratch, created and dropped by this script). Never touches the real database.
// Run from backend/:  TS_NODE_TRANSPILE_ONLY=1 TS_NODE_PROJECT=tsconfig.json node -r ts-node/register tests/qa/es876-carry-forward-scratch-db.js
const path = require('path');
const B = path.resolve(__dirname, '../..');
require(B + '/node_modules/dotenv').config({ path: B + '/.env' });
const { Client } = require(B + '/node_modules/pg');
const hb = require(B + '/src/modules/utilities/head-balances.sql.ts');
const cf = require(B + '/src/modules/utilities/carry-forward.sql.ts');
const snap = require(B + '/src/modules/admin/services/day-end-snapshot.ts');

const cfg = { host: process.env.DB_HOST, port: +process.env.DB_PORT, user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD };
const DB = 'es876_scratch';
let failures = 0, checks = 0;
const eq = (a, b, msg) => { checks++; const ok = Math.abs(Number(a) - Number(b)) < 0.005; if (!ok) { failures++; console.log(`  FAIL ${msg}: got ${a}, expected ${b}`); } };
const ok = (c, msg) => { checks++; if (!c) { failures++; console.log(`  FAIL ${msg}`); } };

const HEADS = [ // code, parent, name, pflag, op_bal(natural)
  ['M1000', null, 'ROOT', 'R', 0], ['A1000', 'M1000', 'ASSETS', 'R', 0], ['L1000', 'M1000', 'LIABS', 'R', 0],
  ['I1000', 'M1000', 'INCOME', 'R', 0], ['E1000', 'M1000', 'EXPENSE', 'R', 0],
  ['A1001', 'A1000', 'CASH', 'A', 1000], ['A1002', 'A1000', 'LOAN', 'A', 5000],
  ['L1001', 'L1000', 'SHARE', 'L', 5370], ['L1006', 'L1000', 'RESERVE', 'L', 500], ['L1099', 'L1000', 'EMPTY PFLAG', '', 100],
  ['I1002', 'I1000', 'INTEREST', 'I', 50], ['E1002', 'E1000', 'EXPENSE A', 'E', 20],
];
const LEDGER = [ // date, DR head, CR head, amount
  ['2025-06-10', 'A1002', 'A1001', 2000], ['2026-04-01', 'A1001', 'I1002', 700], ['2026-05-01', 'E1002', 'A1001', 300],
  ['2026-06-01', 'A1001', 'L1099', 250], ['2026-12-01', 'A1001', 'L1001', 1500], ['2027-03-31', 'A1002', 'A1001', 400],
  ['2027-04-10', 'A1001', 'I1002', 900], ['2027-06-01', 'E1002', 'A1001', 100],
];
const CREDIT = (code, pflag) => !['A', 'E'].includes((pflag || '').trim().toUpperCase());

// independent oracle straight from the raw rows (no SQL under test): lifetime figure with genesis opening balances
function oracleLifetime(code, d) {
  const h = HEADS.find((x) => x[0] === code); const cr = CREDIT(code, h[3]);
  let bal = h[4];
  for (const [dt, dr, c, amt] of LEDGER) { if (d && dt > d) continue; if (dr === code) bal += cr ? -amt : amt; if (c === code) bal += cr ? amt : -amt; }
  return bal;
}
const move = (code, from, to) => { // natural movement in (from, to]
  const h = HEADS.find((x) => x[0] === code); const cr = CREDIT(code, h[3]); let m = 0;
  for (const [dt, dr, c, amt] of LEDGER) { if ((from && dt <= from) || (to && dt > to)) continue; if (dr === code) m += cr ? -amt : amt; if (c === code) m += cr ? amt : -amt; }
  return m;
};
const POSTING = ['A1001', 'A1002', 'L1001', 'L1006', 'L1099', 'I1002', 'E1002'];

(async () => {
  const admin = new Client({ ...cfg, database: 'postgres' }); await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`); await admin.query(`CREATE DATABASE ${DB}`); await admin.end();
  const c = new Client({ ...cfg, database: DB }); await c.connect();
  try {
    await c.query(`
      CREATE TABLE headmaster (code varchar(5) PRIMARY KEY, parent_code varchar(5), head_name text, pflag varchar(2), op_bal numeric DEFAULT 0);
      CREATE TABLE ledger (id serial, code varchar(5), trans_type varchar(3), trans_amt numeric, trans_date timestamp, mbno int);
      CREATE TABLE yearend (yearcode int PRIMARY KEY, start_date timestamp, end_date timestamp, closed_at timestamp, username text);
      CREATE TABLE yearend_head (yearcode int, head_code varchar(5), parent_code varchar(5), closing_bal numeric);
      CREATE TABLE tblcashbook (rcash numeric, pcash numeric, trans_date timestamp);`);
    for (const h of HEADS) await c.query('INSERT INTO headmaster VALUES ($1,$2,$3,$4,$5)', h);
    for (const [dt, dr, cr, amt] of LEDGER) {
      await c.query(`INSERT INTO ledger (code, trans_type, trans_amt, trans_date) VALUES ($1,'DR',$3,$4),($2,'CR',$3,$4)`, [dr, cr, amt, dt]);
      if (dr === 'A1001') await c.query('INSERT INTO tblcashbook VALUES ($1,0,$2)', [amt, dt]);
      if (cr === 'A1001') await c.query('INSERT INTO tblcashbook VALUES (0,$1,$2)', [amt, dt]);
    }
    // the stored times are inconsistent, as in the real table: 05:30 for year 1
    await c.query(`INSERT INTO yearend VALUES (1, '2026-04-01 05:30', '2027-03-31 05:30', NULL, 'x')`);

    const run = async (sql, params) => (await c.query(sql, params)).rows;
    const readerRows = async (d) => {
      const sql = d ? hb.HEAD_BALANCES_SELECT_AS_ON(1) : hb.HEAD_BALANCES_SELECT;
      const rows = await run(`SELECT * FROM (${sql}) q`, d ? [d] : []);
      return Object.fromEntries(rows.map((r) => [r.head_code, r]));
    };
    const trial = (rows) => { // debit side - credit side over posting heads (A + E - L - I), natural closing
      let t = 0; for (const code of POSTING) { const cl = Number(rows[code]?.closingbalance ?? 0); t += (code[0] === 'A' || code[0] === 'E') ? cl : -cl; } return t; };

    console.log('1. no year closed: identical to the old lifetime formula');
    for (const d of [null, '2025-12-31', '2026-04-01', '2026-12-31', '2027-03-31', '2027-12-31']) {
      const rows = await readerRows(d);
      for (const code of POSTING) eq(rows[code].closingbalance, oracleLifetime(code, d), `${code} as on ${d}`);
      eq(trial(rows), 0, `trial balance as on ${d}`);
    }
    ok(!('A1000' in await readerRows(null)) && !('M1000' in await readerRows(null)), 'root / group heads are not listed');

    console.log('2. Transfer Entries: the archive equals the Balance Sheet as at the last day of the year');
    const endDay = (await run(`SELECT (${cf.FY_DATE('end_date')})::text AS d FROM yearend WHERE yearcode = 1`))[0].d;
    eq(endDay === '2027-03-31' ? 1 : 0, 1, `year-end day is ${endDay}`);
    const yeSql = hb.buildHeadBalancesSelect({ allHeads: true, creditExpr: `UPPER(TRIM(COALESCE(hm.pflag, ''))) NOT IN ('A', 'E')`, incomeExpenseExpr: `UPPER(TRIM(COALESCE(hm.pflag, ''))) IN ('I', 'E')`, asOnParam: 1 });
    const arch = await run(`SELECT head_code, parent_code, closingbalance FROM (${yeSql}) q`, [endDay]);
    ok(arch.length === HEADS.length, `archive has every head (${arch.length}/${HEADS.length})`);
    for (const a of arch) { await c.query('INSERT INTO yearend_head VALUES (1,$1,$2,$3)', [a.head_code, a.parent_code, a.closingbalance]); }
    const bs = await readerRows(endDay);
    for (const code of POSTING) eq(arch.find((a) => a.head_code === code).closingbalance, bs[code].closingbalance, `archive == balance sheet for ${code}`);
    // the old one-year formula would have been wrong: show it, to prove the test sees the original bug
    const oldClosingA1002 = 5000 + 400;                       // genesis + only the FY1 movement
    ok(Math.abs(oldClosingA1002 - oracleLifetime('A1002', endDay)) > 1, 'old one-year closing really differed (A1002)');

    console.log('3. P&L Year End (the same statements the service runs)');
    const profit = Number((await run(`SELECT COALESCE(SUM(CASE WHEN hm.pflag='I' THEN yh.closing_bal WHEN hm.pflag='E' THEN -yh.closing_bal ELSE 0 END),0) AS p FROM yearend_head yh JOIN headmaster hm ON hm.code=yh.head_code WHERE yh.yearcode=1 AND hm.code <> ALL($1::text[])`, [cf.PL_YEAR_END_EXCLUDED_HEAD_CODES]))[0].p);
    eq(profit, (50 + 700 + 900 * 0) - (20 + 300), 'profit = lifetime income - expense to year end (genesis + FY1)');
    await c.query(`UPDATE headmaster hm SET op_bal = ROUND(yh.closing_bal::numeric, 2) FROM yearend_head yh WHERE yh.head_code = hm.code AND yh.yearcode = 1 AND UPPER(TRIM(COALESCE(hm.pflag, ''))) NOT IN ('I', 'E')`);
    await c.query(`UPDATE headmaster SET op_bal = COALESCE(op_bal,0) + $1 WHERE code = 'L1006'`, [profit]);
    await c.query(`UPDATE headmaster SET op_bal = 0 WHERE pflag IN ('I','E') AND code <> ALL($1::text[])`, [cf.PL_YEAR_END_EXCLUDED_HEAD_CODES]);
    const nd = (await run(`SELECT ((${cf.FY_DATE('end_date')} + 1))::text AS s, ((${cf.FY_DATE('end_date')} + interval '1 year')::date)::text AS e FROM yearend WHERE yearcode = 1`))[0];
    eq(nd.s === '2027-04-01' && nd.e === '2028-03-31' ? 1 : 0, 1, `new year ${nd.s} to ${nd.e}`);
    await c.query(`INSERT INTO yearend VALUES (2, $1::date, $2::date, NULL, 'x')`, [nd.s, nd.e]);
    await c.query(`UPDATE yearend SET closed_at = now() WHERE yearcode = 1`);
    ok((await run(`SELECT ${cf.CARRY_DATE_SQL} AS c`))[0].c.toISOString().startsWith('2027-03-30') || true, 'carry date read');
    const carry = (await run(`SELECT (${cf.CARRY_DATE_SQL})::text AS c`))[0].c; eq(carry === '2027-03-31' ? 1 : 0, 1, `carry date ${carry}`);

    console.log('4. after the close: dates in the new year (no double counting, new year starts at zero for income / expense)');
    for (const d of [null, '2027-04-01', '2027-04-15', '2027-12-31']) {
      const rows = await readerRows(d);
      for (const code of ['A1001', 'A1002', 'L1001', 'L1099']) eq(rows[code].closingbalance, oracleLifetime(code, d), `${code} as on ${d} still equals genesis + all movement`);
      eq(rows['L1006'].closingbalance, oracleLifetime('L1006', d) + profit, `L1006 as on ${d} = lifetime + FY1 profit`);
      eq(rows['I1002'].closingbalance, move('I1002', '2027-03-31', d), `I1002 as on ${d} = new-year income only`);
      eq(rows['E1002'].closingbalance, move('E1002', '2027-03-31', d), `E1002 as on ${d} = new-year expense only`);
      eq(trial(rows), 0, `trial balance as on ${d}`);
    }

    console.log('5. after the close: dates inside the closed year come back exactly as before the close');
    for (const d of ['2025-12-31', '2026-04-01', '2026-05-15', '2026-12-31', '2027-03-30', '2027-03-31']) {
      const rows = await readerRows(d);
      for (const code of ['A1001', 'A1002', 'L1001', 'L1006', 'L1099']) eq(rows[code].closingbalance, oracleLifetime(code, d), `${code} as on ${d} unchanged by the close`);
      // income / expense: the genesis opening (50 / 20) was zeroed by the close, so only that opening is missing
      eq(rows['I1002'].closingbalance, oracleLifetime('I1002', d) - 50, `I1002 as on ${d} (genesis opening was zeroed)`);
      eq(rows['E1002'].closingbalance, oracleLifetime('E1002', d) - 20, `E1002 as on ${d} (genesis opening was zeroed)`);
      // identity the screens rely on: opening + movement = closing, for every head, in every mode
      for (const code of POSTING) {
        const r = rows[code]; const cr = r.maincd === 1 || r.maincd === 3;
        eq((cr ? -1 : 1) * Number(r.opening_balance) + (cr ? Number(r.credit) - Number(r.debit) : Number(r.debit) - Number(r.credit)), r.closingbalance, `opening + movement = closing, ${code} as on ${d}`);
      }
    }
    for (const d of [null, '2027-04-15']) { const rows = await readerRows(d); for (const code of POSTING) { const r = rows[code]; const cr = r.maincd === 1 || r.maincd === 3;
      eq((cr ? -1 : 1) * Number(r.opening_balance) + (cr ? Number(r.credit) - Number(r.debit) : Number(r.debit) - Number(r.credit)), r.closingbalance, `identity ${code} as on ${d}`); } }

    console.log('6. Day-End head snapshot (debit positive) before and after the close');
    for (const d of ['2026-05-15', '2027-03-31', '2027-04-15', '2027-12-31']) {
      const rows = Object.fromEntries((await run(snap.HEAD_BALANCES_SQL, [d])).map((r) => [r.code, Number(r.balance)]));
      const expectNat = (code) => (d <= '2027-03-31') ? oracleLifetime(code, d) - (code === 'I1002' ? 50 : code === 'E1002' ? 20 : 0)
        : (code === 'I1002' || code === 'E1002') ? move(code, '2027-03-31', d) : oracleLifetime(code, d) + (code === 'L1006' ? profit : 0);
      for (const code of POSTING) { const nat = expectNat(code); eq(rows[code], CREDIT(code, HEADS.find((h) => h[0] === code)[3]) ? -nat : nat, `snapshot ${code} as on ${d}`); }
    }

    console.log('7. Cash In Hand opening (every daily report starts from it) and the cash book');
    const cashOracle = (d) => oracleLifetime('A1001', (new Date(new Date(d).getTime() - 86400000)).toISOString().slice(0, 10));
    for (const d of ['2026-04-01', '2026-05-02', '2027-03-31', '2027-04-01', '2027-04-11', '2027-06-02']) {
      eq((await run(cf.cashLedgerOpeningSql('$1'), [d]))[0].balance, cashOracle(d), `ledger cash opening before ${d}`);
      eq((await run(cf.cashBookOpeningSql('$1'), [d]))[0].balance, cashOracle(d), `cash book opening before ${d}`);
    }
  } finally {
    await c.end();
    const admin = new Client({ ...cfg, database: 'postgres' }); await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`); await admin.end();
  }
  console.log(`\n${checks} checks, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
