import { MigrationInterface, QueryRunner } from 'typeorm';

// Kova AI chat list: kova_chats (one row per chat) and kova_conversations.chat_id (which chat a question belongs to). Safe to run twice.
export class KovaChats1797379200000 implements MigrationInterface {
    name = 'KovaChats1797379200000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_chats (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id integer NOT NULL,
                title varchar(120) NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now()
            )`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_chats_user ON kova_chats (user_id, updated_at DESC)`);
        await queryRunner.query(`ALTER TABLE kova_conversations ADD COLUMN IF NOT EXISTS chat_id uuid`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_conv_chat ON kova_conversations (chat_id, created_at)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE kova_conversations DROP COLUMN IF EXISTS chat_id`);
        await queryRunner.query(`DROP TABLE IF EXISTS kova_chats`);
    }
}
