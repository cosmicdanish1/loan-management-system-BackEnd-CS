import { DataSource } from 'typeorm';

let ready: Promise<void> | null = null;

/**
 * ES-749 / ES-635: the table that keeps a copy of everything a reversal removes and of every rejected voucher.
 * Created once, idempotent. `action` is REVERSED or REJECTED.
 */
export function ensureVoucherAuditTable(dataSource: DataSource): Promise<void> {
    if (!ready) {
        ready = (async () => {
            await dataSource.query(`
                CREATE TABLE IF NOT EXISTS voucher_reversal_audit (
                    id            BIGSERIAL PRIMARY KEY,
                    voucher_no    VARCHAR(40) NOT NULL,
                    voucher_type  VARCHAR(20),
                    voucher_date  DATE,
                    total_amount  NUMERIC(18,2),
                    loan_case_no  VARCHAR(30),
                    reversed_by   VARCHAR(100) NOT NULL,
                    reversed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    reason        TEXT,
                    snapshot      JSONB NOT NULL
                )`);
            await dataSource.query(`ALTER TABLE voucher_reversal_audit ADD COLUMN IF NOT EXISTS action VARCHAR(12) NOT NULL DEFAULT 'REVERSED'`);
            await dataSource.query(`CREATE INDEX IF NOT EXISTS idx_voucher_reversal_audit_voucher ON voucher_reversal_audit (voucher_no, reversed_at DESC)`);
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}
