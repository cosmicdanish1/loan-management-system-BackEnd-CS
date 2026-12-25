import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Read indexes on ledger (about 1.6 million rows).
 * ES-497: every Pass asks for MAX(ledgerid) while it holds the shared ledger lock. Without an index that read the whole table
 * (over one second), so vouchers passed at the same moment waited for each other.
 * ES-1040: the yearly RD/CD preview reads the L1004 lines of every member; this small partial index answers it without
 * fetching the scattered ledger rows.
 */
export class LedgerReadIndexes1797811200000 implements MigrationInterface {
    name = 'LedgerReadIndexes1797811200000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_ledger_ledgerid ON ledger (ledgerid)`);
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_rdcd_member ON ledger (mbno, trans_date)
            INCLUDE (trans_type, trans_amt, receipt_vchr_no, ledgerid) WHERE TRIM(code) = 'L1004'`);
        // the same preview leaves out deposits that are really posted interest, by looking for its partner line in the same voucher;
        // a payroll voucher has thousands of lines, so that look-up needs the member as well
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_interest_partner ON ledger (mbno, receipt_vchr_no)
            WHERE TRIM(code) IN ('E1026', 'L1024', 'L1003')`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_interest_partner`);
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_rdcd_member`);
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_ledgerid`);
    }
}
