import { MigrationInterface, QueryRunner } from 'typeorm';

// GET /dashboard-summary/cash-trend sums ledger rows by head code and date, and GET /utilities/head-master sums
// them by head code. Both read the whole 1.6M-row ledger table today. These covering indexes carry the columns
// those sums need, so Postgres answers from the index alone. Only indexes are added: no data or results change.
// Running it twice does nothing new.
export class LedgerHeadCodeIndexes1796688000000 implements MigrationInterface {
    name = 'LedgerHeadCodeIndexes1796688000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_code_date
            ON ledger (code, trans_date) INCLUDE (trans_type, trans_amt)
        `);
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_code_cover
            ON ledger (code) INCLUDE (trans_type, trans_amt)
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_code_date`);
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_code_cover`);
    }
}
