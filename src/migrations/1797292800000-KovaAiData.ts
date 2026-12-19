import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-1198: Kova AI history (kova_conversations, 90 days, owner only) and audit log (kova_audit, 2 years). Safe to run twice.
export class KovaAiData1797292800000 implements MigrationInterface {
    name = 'KovaAiData1797292800000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_conversations (
                id bigserial PRIMARY KEY,
                user_id integer NOT NULL,
                question text NOT NULL,
                reply_kind varchar(10) NOT NULL,
                tool varchar(60),
                status varchar(20),
                reply_text text,
                row_count integer NOT NULL DEFAULT 0,
                created_at timestamptz NOT NULL DEFAULT now()
            )`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_conv_user_time ON kova_conversations (user_id, created_at DESC)`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_audit (
                id bigserial PRIMARY KEY,
                at timestamptz NOT NULL,
                user_id integer NOT NULL,
                username varchar(100),
                tool varchar(60) NOT NULL,
                args jsonb NOT NULL DEFAULT '{}'::jsonb,
                status varchar(20) NOT NULL,
                row_count integer NOT NULL DEFAULT 0,
                duration_ms integer NOT NULL DEFAULT 0,
                message text
            )`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_audit_at ON kova_audit (at DESC)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS kova_audit`);
        await queryRunner.query(`DROP TABLE IF EXISTS kova_conversations`);
    }
}
