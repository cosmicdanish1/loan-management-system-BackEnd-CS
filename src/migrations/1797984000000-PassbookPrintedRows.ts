import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ES-1312: the passbook prints in date order, but the print record kept only one ledger number ("printed up to here"). The rows
 * that are printed above that number are now kept beside it, so a stopped print neither repeats nor skips a row.
 * Only adds an empty column. Safe to run again.
 */
export class PassbookPrintedRows1797984000000 implements MigrationInterface {
    name = 'PassbookPrintedRows1797984000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE IF EXISTS bank_passbook ADD COLUMN IF NOT EXISTS printed_ledger_ids integer[] NOT NULL DEFAULT '{}'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE IF EXISTS bank_passbook DROP COLUMN IF EXISTS printed_ledger_ids`);
    }
}
