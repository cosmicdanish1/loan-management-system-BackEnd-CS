import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

type Query = (sql: string, params?: any[]) => Promise<any>;

function assertMonthYear(month: number, year: number): void {
    // ES-370: a month outside 1-12 or a silly year would write junk rows
    if (!Number.isInteger(Number(month)) || Number(month) < 1 || Number(month) > 12) {
        throw new BadRequestException('month must be a whole number from 1 to 12.');
    }
    if (!Number.isInteger(Number(year)) || Number(year) < 1900 || Number(year) > 2100) {
        throw new BadRequestException('year must be a whole number from 1900 to 2100.');
    }
}

/** ES-943: every capture leaves one audit row (who/what/when/how many); created on first use. */
export async function ensureLoanMonthEndAuditTable(query: Query): Promise<void> {
    await query(
        `CREATE TABLE IF NOT EXISTS loan_month_end_audit (
            id            SERIAL PRIMARY KEY,
            snapshot_month INT NOT NULL,
            snapshot_year  INT NOT NULL,
            captured       INT NOT NULL,
            source         VARCHAR(20) NOT NULL,
            run_by         VARCHAR(100),
            day_end_process_id INT,
            run_at         TIMESTAMP NOT NULL DEFAULT NOW()
        )`,
    );
}

/**
 * Writes the month-end loan balance snapshot through the given query function (a pool, or a queryRunner inside a
 * transaction). Safe to run twice for the same month: rows are upserted on (mbno, month, year), and members whose
 * loans are all repaid since an earlier run are zeroed, never left with a stale balance. The data is always today's
 * balances, so callers decide which month is allowed (Day End: the month being closed).
 */
export async function writeLoanMonthEndSnapshot(
    query: Query, month: number, year: number,
    audit: { source: 'DAY_END' | 'MANUAL'; runBy?: string; processId?: number },
): Promise<{ captured: number }> {
    assertMonthYear(month, year);
    month = Number(month);
    year = Number(year);
    // BUG FIX 39: ALN is the emergency type every real loan uses, not only 'ELN'
    const activeLoans = await query(
        `SELECT
            mbno,
            SUM(CASE WHEN loantype IN ('ELN','ALN','A','E','EMR','ADD') OR loantype ILIKE '%EMERGENCY%' THEN balance ELSE 0 END) as emergency_balance,
            SUM(CASE WHEN loantype IN ('ELN','ALN','A','E','EMR','ADD') OR loantype ILIKE '%EMERGENCY%' THEN 0 ELSE balance END) as regular_balance
         FROM loan_master
         WHERE balance > 0
         GROUP BY mbno`,
    );
    let count = 0;
    for (const row of activeLoans) {
        await query(
            `INSERT INTO loan_monthly_balance
                (mbno, snapshot_month, snapshot_year, regular_loan_balance, emergency_loan_balance, snapshot_date)
             VALUES ($1, $2, $3, $4, $5, CURRENT_DATE)
             ON CONFLICT (mbno, snapshot_month, snapshot_year) DO UPDATE
                 SET regular_loan_balance   = EXCLUDED.regular_loan_balance,
                     emergency_loan_balance = EXCLUDED.emergency_loan_balance,
                     snapshot_date          = EXCLUDED.snapshot_date`,
            [row.mbno, month, year, parseFloat(row.regular_balance || 0), parseFloat(row.emergency_balance || 0)],
        );
        count++;
    }
    // a second run: a member whose loans were repaid in between must not keep the earlier balance
    await query(
        `UPDATE loan_monthly_balance SET regular_loan_balance = 0, emergency_loan_balance = 0, snapshot_date = CURRENT_DATE
          WHERE snapshot_month = $1 AND snapshot_year = $2
            AND mbno NOT IN (SELECT mbno FROM loan_master WHERE balance > 0)
            AND (regular_loan_balance <> 0 OR emergency_loan_balance <> 0)`,
        [month, year],
    );
    await ensureLoanMonthEndAuditTable(query);
    await query(
        `INSERT INTO loan_month_end_audit (snapshot_month, snapshot_year, captured, source, run_by, day_end_process_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [month, year, count, audit.source, audit.runBy ?? null, audit.processId ?? null],
    );
    return { captured: count };
}

/**
 * ES-943: Day End calls this once the working day is the last day of a month, for that month only. Returns what
 * happened; the caller runs it behind a savepoint, so a failure never stops Day End.
 */
export async function captureLoanMonthEndAtDayEnd(query: Query, processDate: Date, processId: number): Promise<any> {
    const d = new Date(processDate);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    if (next.getMonth() === d.getMonth()) return { skipped: true, message: 'Not the last day of the month.' };
    const month = d.getMonth() + 1, year = d.getFullYear();
    const r = await writeLoanMonthEndSnapshot(query, month, year, { source: 'DAY_END', runBy: 'day-end', processId });
    return { skipped: false, month, year, captured: r.captured };
}

@Injectable()
export class LoanMonthEndService {
    private readonly logger = new Logger('LoanMonthEndService');

    constructor(private readonly dataSource: DataSource) {}

    /**
     * Capture month-end loan balance snapshot for all members with active loans.
     * Safe to re-run — uses ON CONFLICT DO UPDATE. Day End also calls it (ES-943); this is the manual door.
     */
    async captureMonthEndSnapshot(month: number, year: number, runBy?: string): Promise<{ success: boolean; captured: number; message: string }> {
        assertMonthYear(month, year);
        month = Number(month);
        year = Number(year);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            const { captured } = await writeLoanMonthEndSnapshot(
                (sql, params) => queryRunner.query(sql, params), month, year, { source: 'MANUAL', runBy });
            await queryRunner.commitTransaction();
            return { success: true, captured, message: `Captured ${captured} member balances for ${month}/${year}` };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            throw new Error('Month-end snapshot failed: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    async getMonthlyBalanceReport(month: number, year: number): Promise<any[]> {
        // ES-370: an invalid month or year is a 400, not an empty 200 report
        assertMonthYear(month, year);
        return this.dataSource.query(
            `SELECT
                lmb.mbno,
                CONCAT(m.f_name, ' ', m.l_name) as member_name,
                lmb.regular_loan_balance,
                lmb.emergency_loan_balance,
                (lmb.regular_loan_balance + lmb.emergency_loan_balance) as total_outstanding,
                lmb.snapshot_date
             FROM loan_monthly_balance lmb
             LEFT JOIN member_master m ON m.mbno = lmb.mbno
             WHERE lmb.snapshot_month = $1 AND lmb.snapshot_year = $2
             ORDER BY lmb.mbno`,
            [month, year]
        );
    }

    async getMemberBalanceHistory(mbno: string): Promise<any[]> {
        return this.dataSource.query(
            `SELECT snapshot_month, snapshot_year, regular_loan_balance, emergency_loan_balance,
                    (regular_loan_balance + emergency_loan_balance) as total_outstanding, snapshot_date
             FROM loan_monthly_balance
             WHERE mbno = $1
             ORDER BY snapshot_year DESC, snapshot_month DESC`,
            [mbno]
        );
    }
}
