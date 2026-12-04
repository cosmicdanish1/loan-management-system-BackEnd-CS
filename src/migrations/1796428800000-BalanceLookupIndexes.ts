import { MigrationInterface, QueryRunner } from 'typeorm';

// Member balance lookups (GET /utilities/balance/member/:id and /realtime) asked the 1.6M-row ledger for a member's
// latest posting date. With only single-column indexes Postgres walked the whole trans_date index backwards (3-6 s for
// a member with no postings). (mbno, trans_date) answers MAX(trans_date) for one member straight from the index.
// loan_master had no index on mbno alone (only (loancaseno, mbno)). Only indexes are added: no data or query results change.
// Running it twice does nothing new (IF NOT EXISTS).
export class BalanceLookupIndexes1796428800000 implements MigrationInterface {
    name = 'BalanceLookupIndexes1796428800000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_ledger_mbno_date ON ledger (mbno, trans_date)`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_loan_master_mbno ON loan_master (mbno)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_mbno_date`);
        await queryRunner.query(`DROP INDEX IF EXISTS idx_loan_master_mbno`);
    }
}
