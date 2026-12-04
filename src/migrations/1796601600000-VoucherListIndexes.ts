import { MigrationInterface, QueryRunner } from 'typeorm';

// GET /print-voucher/list/by-date and /journal/list/by-date list every voucher ever posted. They read the whole
// 1.6M-row ledger (about 0.4-0.6 s alone, seconds when several run at once) because the ledger only has single-column
// indexes. These two partial indexes hold only the voucher rows each list reads, already in voucher order, so the lists
// come from a small index instead of the table. The WHERE parts are written exactly as the queries write them, so
// Postgres can use them. Only indexes are added: no data or query results change. Running it twice does nothing new.
export class VoucherListIndexes1796601600000 implements MigrationInterface {
    name = 'VoucherListIndexes1796601600000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_voucher_journal
            ON ledger (receipt_vchr_no, trans_date)
            WHERE receipt_vchr_no <> '' AND vchr_type IN ('JV', 'J')
        `);
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_ledger_voucher_receipt_payment
            ON ledger (receipt_vchr_no, trans_date)
            WHERE receipt_vchr_no <> '' AND vchr_type IN ('P', 'R')
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_voucher_journal`);
        await queryRunner.query(`DROP INDEX IF EXISTS idx_ledger_voucher_receipt_payment`);
    }
}
