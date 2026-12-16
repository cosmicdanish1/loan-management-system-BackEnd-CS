// ES-901: gives a member number held by two DIFFERENT people to the person stored first (they keep it) and a new, free
// member number to every later row, then prints what it changed. Dry run by default; pass --apply to write.
// Rows linked to the old number (ledger, loans, vouchers ...) cannot be told apart, so they stay with the number's first holder:
// look at the printed list afterwards. Run only on test / reviewed data.
require('dotenv').config();
const { Client } = require('pg');
(async () => {
    const apply = process.argv.includes('--apply');
    const c = new Client({
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432), user: process.env.DB_USERNAME || process.env.DB_USER,
        password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE || process.env.DB_NAME,
    });
    await c.connect();
    try {
        await c.query('BEGIN');
        const dup = await c.query(`SELECT mbno FROM member_master GROUP BY mbno HAVING COUNT(*) > 1 ORDER BY mbno`);
        let next = Number((await c.query(`SELECT COALESCE(MAX(mbno), 990000000) AS m FROM member_master WHERE mbno BETWEEN 990000000 AND 999999999`)).rows[0].m) + 1;
        for (const { mbno } of dup.rows) {
            const rows = (await c.query(`SELECT ctid::text AS id, f_name, l_name, pfno FROM member_master WHERE mbno = $1 ORDER BY ctid`, [mbno])).rows;
            for (const r of rows.slice(1)) {
                // an exact copy of the first row is not another person: the migration removes it
                if (r.f_name === rows[0].f_name && r.l_name === rows[0].l_name && String(r.pfno) === String(rows[0].pfno)) continue;
                console.log(`${apply ? 'RENUMBER' : 'would renumber'} ${mbno} (${r.f_name} ${r.l_name}, pf ${r.pfno}) -> ${next}`);
                await c.query(`UPDATE member_master SET mbno = $1 WHERE ctid = $2::tid`, [next, r.id]);
                next++;
            }
        }
        await c.query(apply ? 'COMMIT' : 'ROLLBACK');
        if (!dup.rows.length) console.log('No shared member numbers.');
    } catch (e) { await c.query('ROLLBACK'); console.error(e.message); process.exitCode = 1; } finally { await c.end(); }
})();
