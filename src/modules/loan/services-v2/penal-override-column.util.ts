import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * ES-1001: loan_master.penal_override comes from migration 1794528000000. On a database that has not run it yet the column is
 * added once at server start, on its own short statement. It must never be added inside a posting: ALTER TABLE locks the whole
 * loan table until that posting ends, and the posting itself then waits for a read made on another connection, so both hang.
 */
export async function ensurePenalOverrideColumn(dataSource: DataSource, logger: Logger): Promise<void> {
    try {
        const col = await dataSource.query(
            `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'loan_master' AND column_name = 'penal_override' LIMIT 1`);
        if (col.length > 0) return;
        await dataSource.query(`ALTER TABLE loan_master ADD COLUMN IF NOT EXISTS penal_override numeric(6,2)`);
    } catch (e) {
        logger.warn('Could not check / add loan_master.penal_override (run the pending migrations): ' + (e as Error)?.message);
    }
}
