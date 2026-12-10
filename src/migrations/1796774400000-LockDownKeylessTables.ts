import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ES-899: three tables had no real key.
 *  - system_configs: id had a sequence but no primary key, and one junk row had key NULL.
 *  - user_activities: id had no primary key and no default, so no insert could ever get an id.
 *  - user_preferences: nothing stopped two preference rows for one user.
 * Every step checks first, so the migration can be run again safely.
 */
export class LockDownKeylessTables1796774400000 implements MigrationInterface {
    name = 'LockDownKeylessTables1796774400000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        // system_configs: remove the key-less junk row, then add the primary key
        await queryRunner.query(`DELETE FROM "system_configs" WHERE "key" IS NULL`);
        await queryRunner.query(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'system_configs'::regclass AND contype = 'p') THEN
                ALTER TABLE "system_configs" ADD CONSTRAINT "PK_system_configs_id" PRIMARY KEY ("id");
              END IF;
            END $$;`);

        // user_activities: give id a sequence and a primary key
        await queryRunner.query(`CREATE SEQUENCE IF NOT EXISTS "user_activities_id_seq" OWNED BY "user_activities"."id"`);
        await queryRunner.query(`
            SELECT setval('user_activities_id_seq', COALESCE((SELECT MAX("id") FROM "user_activities"), 0) + 1, false)`);
        await queryRunner.query(`ALTER TABLE "user_activities" ALTER COLUMN "id" SET DEFAULT nextval('user_activities_id_seq')`);
        await queryRunner.query(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_activities'::regclass AND contype = 'p') THEN
                ALTER TABLE "user_activities" ADD CONSTRAINT "PK_user_activities_id" PRIMARY KEY ("id");
              END IF;
            END $$;`);

        // user_preferences: keep the newest row per user, then make userId unique
        await queryRunner.query(`
            DELETE FROM "user_preferences" a
            USING "user_preferences" b
            WHERE a."userId" = b."userId" AND a."id" < b."id"`);
        await queryRunner.query(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_preferences'::regclass AND conname = 'UQ_user_preferences_userId') THEN
                ALTER TABLE "user_preferences" ADD CONSTRAINT "UQ_user_preferences_userId" UNIQUE ("userId");
              END IF;
            END $$;`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "user_preferences" DROP CONSTRAINT IF EXISTS "UQ_user_preferences_userId"`);
        await queryRunner.query(`ALTER TABLE "user_activities" DROP CONSTRAINT IF EXISTS "PK_user_activities_id"`);
        await queryRunner.query(`ALTER TABLE "user_activities" ALTER COLUMN "id" DROP DEFAULT`);
        await queryRunner.query(`ALTER TABLE "system_configs" DROP CONSTRAINT IF EXISTS "PK_system_configs_id"`);
        // the deleted junk row is not restored
    }
}
