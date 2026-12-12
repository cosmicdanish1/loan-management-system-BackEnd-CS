import { DataSource } from 'typeorm';

/**
 * ES-755: one audit trail for changes to the chart of accounts and the opening balances: who changed what, when,
 * and what it was before. Head Master add / change / delete, Head Opening Balance save and apply, Build Tree.
 *
 * The table is created on first use (idempotent). Writes go through the SAME transaction as the change, so a change
 * that is rolled back leaves no audit row and a change that is kept always has one.
 */
export type ChangeAuditAction =
    | 'HEAD_ADD' | 'HEAD_UPDATE' | 'HEAD_DELETE'
    | 'OPENING_SAVE' | 'OPENING_APPLY' | 'TREE_REBUILD' | 'PL_YEAR_END';

let tableReady: Promise<void> | null = null;

export function ensureChangeAuditTable(dataSource: DataSource): Promise<void> {
    if (!tableReady) {
        tableReady = (async () => {
            await dataSource.query(`
                CREATE TABLE IF NOT EXISTS head_change_audit (
                    id          BIGSERIAL PRIMARY KEY,
                    action      VARCHAR(20) NOT NULL,
                    head_code   VARCHAR(10),
                    yearcode    INTEGER,
                    changed_by  VARCHAR(100) NOT NULL,
                    changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    old_value   JSONB,
                    new_value   JSONB,
                    note        TEXT
                )`);
            await dataSource.query(`CREATE INDEX IF NOT EXISTS idx_head_change_audit_head ON head_change_audit (head_code, changed_at DESC)`);
            await dataSource.query(`CREATE INDEX IF NOT EXISTS idx_head_change_audit_action ON head_change_audit (action, changed_at DESC)`);
        })().catch((e) => { tableReady = null; throw e; });
    }
    return tableReady;
}

export async function writeChangeAudit(
    runner: { query: (sql: string, params?: any[]) => Promise<any> },
    entry: { action: ChangeAuditAction; changedBy: string; headCode?: string | null; yearcode?: number | null; oldValue?: any; newValue?: any; note?: string },
): Promise<void> {
    await runner.query(
        `INSERT INTO head_change_audit (action, head_code, yearcode, changed_by, old_value, new_value, note)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
        [
            entry.action,
            entry.headCode ?? null,
            entry.yearcode ?? null,
            (entry.changedBy || 'system').slice(0, 100),
            entry.oldValue === undefined ? null : JSON.stringify(entry.oldValue),
            entry.newValue === undefined ? null : JSON.stringify(entry.newValue),
            entry.note ? String(entry.note).slice(0, 500) : null,
        ],
    );
}
