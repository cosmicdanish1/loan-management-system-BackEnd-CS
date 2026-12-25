import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ES-898: a right, a sign-in row or a user-info row can no longer be written for a user who does not exist, and it goes away with
 * the user. NOT VALID: rows of users deleted in the past stay as they are; nothing is removed here
 * (scripts/cleanup-orphan-user-rows.js lists them, and removes them only with --apply). Safe to run again.
 */
export class UserRowsForeignKeys1797897600000 implements MigrationInterface {
    name = 'UserRowsForeignKeys1797897600000';

    private readonly tables = ['userrights', 'logintime', 'userinfo'];

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const table of this.tables) {
            await queryRunner.query(`
                DO $$ BEGIN
                    IF to_regclass('${table}') IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_${table}_user' AND conrelid = '${table}'::regclass) THEN
                        ALTER TABLE ${table} ADD CONSTRAINT fk_${table}_user
                            FOREIGN KEY (userid) REFERENCES usermaster (userid) ON DELETE CASCADE NOT VALID;
                    END IF;
                END $$`);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const table of this.tables) await queryRunner.query(`ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS fk_${table}_user`);
    }
}
