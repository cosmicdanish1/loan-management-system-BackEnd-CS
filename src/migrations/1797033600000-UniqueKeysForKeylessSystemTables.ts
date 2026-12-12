import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-898: userrights, userleveldefaultrights, logintime and userinfo declare composite keys in their entities but the live tables
// have none, so duplicate rows pile up. For each table: exact duplicates of the key are reduced to one row (the first stored one is
// kept, so no distinct data is lost for the rights tables), then a unique index is created. Orphan rows (users that no longer exist)
// are NOT removed here: that is a separate clean-up decision. Safe to run twice: a table that is missing, lacks a key column, or
// already has the unique index is skipped.
export class UniqueKeysForKeylessSystemTables1797033600000 implements MigrationInterface {
    name = 'UniqueKeysForKeylessSystemTables1797033600000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        const specs: Array<{ table: string; cols: string[] }> = [
            { table: 'userrights', cols: ['userid', 'menuid'] },
            { table: 'userleveldefaultrights', cols: ['userlevelid', 'menuid'] },
            { table: 'logintime', cols: ['login_date', 'userid'] },
            { table: 'userinfo', cols: ['userid'] },
        ];
        for (const { table, cols } of specs) {
            const list = cols.join(', ');
            await queryRunner.query(`
                DO $$
                BEGIN
                    IF to_regclass('public.${table}') IS NOT NULL
                       AND (SELECT COUNT(*) FROM information_schema.columns
                             WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = ANY(ARRAY[${cols.map((c) => `'${c}'`).join(',')}])) = ${cols.length}
                       AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_${table}_key') THEN
                        DELETE FROM ${table} t USING ${table} d
                         WHERE ${cols.map((c) => `t.${c} IS NOT DISTINCT FROM d.${c}`).join(' AND ')}
                           AND t.ctid > d.ctid;
                        CREATE UNIQUE INDEX uq_${table}_key ON ${table} (${list});
                    END IF;
                END $$;
            `);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const t of ['userrights', 'userleveldefaultrights', 'logintime', 'userinfo']) {
            await queryRunner.query(`DROP INDEX IF EXISTS uq_${t}_key`);
        }
    }
}
