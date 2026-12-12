// ES-1018: lists which migration files are not recorded in the TypeORM `migrations` table and, only with --apply and
// --names, records the ones the operator has CHECKED are already in the database (so `npm run migration:run` then runs
// only the real gaps). Read-only by default; it never runs a migration and never deletes a row.
//
//   node scripts/baseline-migrations.js                      -> report only
//   node scripts/baseline-migrations.js --apply --names A,B  -> insert rows for those migration class names
//   node scripts/baseline-migrations.js --apply --all-but X,Y -> insert every unrecorded file except X,Y
//
// Migration name = class name with its 13-digit timestamp, e.g. CreateDashboardNotices1754236800000.
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Client } = require('pg');

function arg(name) {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : null;
}

(async () => {
    const dir = path.join(__dirname, '..', 'src', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => /^\d{13}-.+\.ts$/.test(f)).sort();
    const entries = files.map((f) => {
        const ts = f.slice(0, 13);
        const base = f.slice(14, -3);
        return { file: f, timestamp: Number(ts), name: `${base}${ts}` };
    });
    const dup = entries.filter((e, i) => entries.findIndex((x) => x.timestamp === e.timestamp) !== i);
    if (dup.length) console.warn('DUPLICATE TIMESTAMPS:', dup.map((d) => d.file).join(', '));

    const client = new Client({
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '5432', 10),
        user: process.env.DB_USERNAME,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_DATABASE,
    });
    await client.connect();
    try {
        await client.query(`CREATE TABLE IF NOT EXISTS migrations (id SERIAL PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL)`);
        const rec = (await client.query(`SELECT id, "timestamp", name FROM migrations ORDER BY id`)).rows;
        const recorded = new Set(rec.map((r) => r.name));
        const known = new Set(entries.map((e) => e.name));
        const missing = entries.filter((e) => !recorded.has(e.name));
        const ghosts = rec.filter((r) => !known.has(r.name));
        console.log(`Files: ${entries.length}, recorded: ${rec.length}, not recorded: ${missing.length}`);
        if (ghosts.length) console.log('Recorded but no file (ghost rows):', ghosts.map((g) => g.name).join(', '));
        missing.forEach((m) => console.log('  not recorded:', m.name));

        if (!process.argv.includes('--apply')) return console.log('\nReport only. Nothing changed.');
        let pick = [];
        if (arg('--names')) {
            const want = new Set(arg('--names').split(',').map((s) => s.trim()).filter(Boolean));
            pick = missing.filter((m) => want.has(m.name));
        } else if (arg('--all-but')) {
            const skip = new Set(arg('--all-but').split(',').map((s) => s.trim()).filter(Boolean));
            pick = missing.filter((m) => !skip.has(m.name));
        } else {
            return console.error('--apply needs --names A,B or --all-but X,Y (check each migration is really in the database first).');
        }
        await client.query('BEGIN');
        for (const m of pick) {
            await client.query(`INSERT INTO migrations ("timestamp", name) VALUES ($1, $2)`, [m.timestamp, m.name]);
            console.log('  recorded:', m.name);
        }
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('FAILED:', e.message);
        process.exitCode = 1;
    } finally {
        await client.end();
    }
})();
