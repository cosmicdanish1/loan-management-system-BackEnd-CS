import { MigrationInterface, QueryRunner } from 'typeorm';

// Kova AI answer feedback: kova_feedback (a like or dislike per answer, with an optional reason) and kova_corrections (the right
// answer an administrator wrote for a disliked question). No rows of data are ever stored. Safe to run twice.
export class KovaFeedback1797465600000 implements MigrationInterface {
    name = 'KovaFeedback1797465600000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_feedback (
                id bigserial PRIMARY KEY,
                user_id integer NOT NULL,
                username varchar(100),
                ref varchar(80),
                value smallint NOT NULL,
                reason varchar(40),
                comment varchar(300),
                question varchar(300) NOT NULL,
                question_key varchar(200) NOT NULL,
                kind varchar(10) NOT NULL,
                tool varchar(60),
                answer_text text,
                answer_key text,
                status varchar(10) NOT NULL DEFAULT 'open',
                resolved_by varchar(100),
                resolved_at timestamptz,
                created_at timestamptz NOT NULL DEFAULT now()
            )`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_kova_feedback_ref ON kova_feedback (user_id, ref) WHERE ref IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_feedback_status ON kova_feedback (status, created_at DESC)`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_feedback_key ON kova_feedback (question_key)`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_corrections (
                id serial PRIMARY KEY,
                question varchar(300) NOT NULL,
                question_key varchar(200) NOT NULL,
                answer text NOT NULL,
                created_by varchar(100),
                active boolean NOT NULL DEFAULT true,
                created_at timestamptz NOT NULL DEFAULT now()
            )`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_corrections_active ON kova_corrections (active, created_at DESC)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS kova_corrections`);
        await queryRunner.query(`DROP TABLE IF EXISTS kova_feedback`);
    }
}
