import { MigrationInterface, QueryRunner } from 'typeorm';

// Every posting reads MAX(trans_no) from the ledger to get the next number. Without an index PostgreSQL read the whole table
// each time (3.4 s on a 1.6 million row ledger) while the posting held the shared id lock, so other postings waited too.
// Adds an index only; no data changes. Running it twice does nothing new.
export class LedgerTransNoIndex1797638400000 implements MigrationInterface {
    name = 'LedgerTransNoIndex1797638400000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_ledger_trans_no ON ledger (trans_no)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_trans_no`);
    }
}
