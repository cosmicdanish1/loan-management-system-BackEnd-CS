/**
 * ES-902: lists (default) or deletes the UNPOSTED demand_master rows whose month/year is outside a sensible window.
 *   node scripts/cleanup-future-demand-rows.js              -> dry run: counts and a sample, deletes nothing
 *   node scripts/cleanup-future-demand-rows.js --apply      -> deletes only rows with demand_posted = 'N' that are outside the window
 * Window: year 2015 .. (current year + 1), month 1..12. Posted rows are never touched. Run it only after checking the dry run.
 * The delete runs in one transaction and writes the deleted rows to demand_master_cleanup_es902 first (created if missing).
 */
require('dotenv').config();
const { Client } = require('pg');

(async () => {
    const apply = process.argv.includes('--apply');
    const c = new Client({
        host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432', 10),
        user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE,
    });
    await c.connect();
    const maxYear = new Date().getFullYear() + 1;
    const where = `COALESCE(demand_posted, 'N') = 'N' AND (demand_for_year < 2015 OR demand_for_year > ${maxYear} OR demand_for_month NOT BETWEEN 1 AND 12)`;
    const sum = await c.query(`SELECT demand_for_year, demand_for_month, COUNT(*)::int AS n, COALESCE(SUM(balance_for_month),0) AS balance FROM demand_master WHERE ${where} GROUP BY 1,2 ORDER BY 1,2`);
    console.table(sum.rows);
    const total = sum.rows.reduce((a, r) => a + r.n, 0);
    console.log(`rows outside the window and unposted: ${total}`);
    if (!apply) { console.log('Dry run only. Add --apply to delete them (they are copied to demand_master_cleanup_es902 first).'); await c.end(); return; }
    try {
        await c.query('BEGIN');
        await c.query(`CREATE TABLE IF NOT EXISTS demand_master_cleanup_es902 AS SELECT * FROM demand_master WHERE false`);
        await c.query(`INSERT INTO demand_master_cleanup_es902 SELECT * FROM demand_master WHERE ${where}`);
        const del = await c.query(`DELETE FROM demand_master WHERE ${where}`);
        await c.query('COMMIT');
        console.log(`deleted ${del.rowCount} rows (copy kept in demand_master_cleanup_es902)`);
    } catch (e) { await c.query('ROLLBACK'); console.error('rolled back:', e.message); process.exitCode = 1; }
    await c.end();
})();
