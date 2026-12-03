import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-41: Jira polling state (last status / last comment announced per ticket, and the poll watermark). Safe to run twice.
export class CreateJiraTicketWatch1796342400000 implements MigrationInterface {
    name = 'CreateJiraTicketWatch1796342400000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "jira_ticket_watch" (
                "issue_key" varchar(40) PRIMARY KEY,
                "status_name" varchar(80),
                "last_comment_id" varchar(30),
                "seen_at" timestamptz NOT NULL DEFAULT now()
            )
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS "jira_ticket_watch"`);
    }
}
