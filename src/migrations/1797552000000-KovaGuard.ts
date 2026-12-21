import { MigrationInterface, QueryRunner } from 'typeorm';

// Kova AI misuse guard: kova_strikes (one row per refused request: prompt injection or a harmful request) and kova_access (who is blocked,
// until when, and whether only the developer can switch them back on). Safe to run twice.
export class KovaGuard1797552000000 implements MigrationInterface {
    name = 'KovaGuard1797552000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_strikes (
                id bigserial PRIMARY KEY,
                user_id integer NOT NULL,
                username varchar(100),
                kind varchar(12) NOT NULL,
                rule varchar(40) NOT NULL,
                question varchar(200),
                cleared boolean NOT NULL DEFAULT false,
                created_at timestamptz NOT NULL DEFAULT now()
            )`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_kova_strikes_user ON kova_strikes (user_id, created_at DESC)`);
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS kova_access (
                user_id integer PRIMARY KEY,
                username varchar(100),
                level varchar(10) NOT NULL DEFAULT 'ok',
                blocked_until timestamptz,
                needs_developer boolean NOT NULL DEFAULT false,
                strikes integer NOT NULL DEFAULT 0,
                reason varchar(60),
                updated_at timestamptz NOT NULL DEFAULT now()
            )`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS kova_access`);
        await queryRunner.query(`DROP TABLE IF EXISTS kova_strikes`);
    }
}
