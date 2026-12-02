import { MigrationInterface, QueryRunner } from 'typeorm';

// Support Desk: the status of a ticket now follows Jira. The current status stays on support_queries
// (status, jira_status_name, status_checked_at); every change is kept as a row in
// support_query_status_history so the window can show how a ticket moved. Existing queries get one
// "CREATED" row so their history starts at the day they were raised. Safe to run twice.
export class SupportQueryStatusHistory1795219200000 implements MigrationInterface {
    name = 'SupportQueryStatusHistory1795219200000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "support_queries" ADD COLUMN IF NOT EXISTS "jira_status_name" varchar(80)`);
        await queryRunner.query(`ALTER TABLE "support_queries" ADD COLUMN IF NOT EXISTS "status_checked_at" timestamptz`);

        if (!(await queryRunner.hasTable('support_query_status_history'))) {
            await queryRunner.query(`
                CREATE TABLE "support_query_status_history" (
                    "id" SERIAL PRIMARY KEY,
                    "query_id" integer NOT NULL REFERENCES "support_queries"("id") ON DELETE CASCADE,
                    "status" varchar(20) NOT NULL,
                    "jira_status_name" varchar(80),
                    "source" varchar(10) NOT NULL DEFAULT 'JIRA',
                    "changed_at" timestamptz NOT NULL DEFAULT now()
                )
            `);
            await queryRunner.query(`CREATE INDEX "idx_support_status_history_query" ON "support_query_status_history" ("query_id", "changed_at")`);
            await queryRunner.query(`
                INSERT INTO "support_query_status_history" ("query_id", "status", "source", "changed_at")
                SELECT "id", "status", 'CREATED', "created_at" FROM "support_queries"
            `);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS "support_query_status_history"`);
        await queryRunner.query(`ALTER TABLE "support_queries" DROP COLUMN IF EXISTS "status_checked_at"`);
        await queryRunner.query(`ALTER TABLE "support_queries" DROP COLUMN IF EXISTS "jira_status_name"`);
    }
}
