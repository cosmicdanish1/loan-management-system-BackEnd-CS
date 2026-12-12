/**
 * ES-898: lists (default) or deletes rows that belong to users that no longer exist in usermaster:
 * userrights, logintime, userinfo, user_preferences.
 *   node scripts/cleanup-orphan-user-rows.js            -> dry run (counts only)
 *   node scripts/cleanup-orphan-user-rows.js --apply    -> deletes them, in one transaction
 * logintime is the sign-in history of deleted users; delete it only if you do not need that history.
 */
require('dotenv').config();
const { Client } = require('pg');
const targets = [
    ['userrights', 'userid'], ['logintime', 'userid'], ['userinfo', 'userid'], ['user_preferences', '"userId"'],
];
(async () => {
    const apply = process.argv.includes('--apply');
    const c = new Client({
        host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432', 10),
        user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE,
    });
    await c.connect();
    try {
        await c.query('BEGIN');
        for (const [t, col] of targets) {
            const exists = await c.query(`SELECT to_regclass('public.${t}') AS r`);
            if (!exists.rows[0].r) { console.log(`${t}: table missing, skipped`); continue; }
            const cond = `${col}::text NOT IN (SELECT userid::text FROM usermaster)`;
            const n = (await c.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE ${cond}`)).rows[0].n;
            if (!apply) console.log(`${t}: ${n} orphan rows`);
            else console.log(`${t}: deleted ${(await c.query(`DELETE FROM ${t} WHERE ${cond}`)).rowCount}`);
        }
        await c.query(apply ? 'COMMIT' : 'ROLLBACK');
    } catch (e) { await c.query('ROLLBACK'); console.error('rolled back:', e.message); process.exitCode = 1; }
    await c.end();
})();
