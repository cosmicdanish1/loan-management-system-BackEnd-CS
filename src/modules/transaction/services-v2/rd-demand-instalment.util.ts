import { Logger } from '@nestjs/common';
import { toDateOnlyString } from '../../rd/rd-date-math';

type Runner = { query: (sql: string, params?: any[]) => Promise<any> };

/** Narrations of the RD instalments that came through the monthly demand (the first one is what the import used to write itself). */
export const RD_FROM_IMPORT = 'Collected via demand import';
export const RD_FROM_POSTING = 'Collected via demand posting';
export const RD_FROM_RECEIPT = 'Collected via demand receipt';

/**
 * The financial year of a demand month and the member's configured monthly RD/CD amount in it. ES-574: a member whose RD/CD comes
 * through the monthly demand and who has no monthly amount for this year gets one now, from this first amount, effective from this
 * month. An amount that is already set (even one that starts in a later month) is never changed.
 * Returns null (and logs) when no financial year covers the month.
 */
export async function ensureRdMonthlyAmount(
    runner: Runner, mbno: any, month: number, year: number, amount: number, logger: Logger,
): Promise<{ yearcode: any; dueDate: string; expected: number } | null> {
    const dueDate = toDateOnlyString(new Date(year, month - 1, 5));
    const yearRows = await runner.query(`SELECT yearcode FROM yearend WHERE start_date <= $1 AND end_date >= $1 LIMIT 1`, [dueDate]);
    if (!yearRows[0]) {
        logger.warn(`No financial year found covering ${month}/${year} — RD installment for member ${mbno} was NOT recorded`);
        return null;
    }
    const yearcode = yearRows[0].yearcode;
    const configRows = await runner.query(
        `SELECT monthly_rd_amount FROM rd_member_config
          WHERE mbno = $1 AND yearcode = $2 AND effective_from_date <= $3
          ORDER BY effective_from_date DESC, id DESC LIMIT 1`, [mbno, yearcode, dueDate]);
    if (!configRows[0]) {
        const anyConfig = await runner.query(`SELECT 1 FROM rd_member_config WHERE mbno = $1 AND yearcode = $2 LIMIT 1`, [mbno, yearcode]);
        if (anyConfig.length === 0) {
            await runner.query(
                `INSERT INTO rd_member_config (mbno, yearcode, monthly_rd_amount, effective_from_date, set_by)
                 VALUES ($1, $2, $3, $4::date, 'DEMAND IMPORT')`,
                [mbno, yearcode, amount, `${year}-${String(month).padStart(2, '0')}-01`]);
        }
    }
    // with nothing configured the paid amount stands in, so the member is never unfairly shown as having paid short
    return { yearcode, dueDate, expected: configRows[0] ? Number(configRows[0].monthly_rd_amount) : amount };
}

/**
 * ES-834: records one member's RD/CD of a demand month as a PAID instalment, at the moment that money is really posted. The amount
 * is taken as given. The payroll takes it in the demand month, so it counts as paid on the due date, not on the day the office posts.
 * With keepCounterPayment an instalment already paid another way is left as it is.
 */
export async function recordRdInstalmentFromDemand(
    runner: Runner, mbno: any, month: number, year: number, amount: number, narration: string, logger: Logger, keepCounterPayment = false,
): Promise<void> {
    const rd = await ensureRdMonthlyAmount(runner, mbno, month, year, amount, logger);
    if (!rd) return;
    await runner.query(
        `INSERT INTO rd_installment_ledger
            (mbno, yearcode, installment_month, installment_year, due_date, expected_amount, paid_amount, paid_date, is_arrear_clearance, narration)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $5, false, $8)
         ON CONFLICT (mbno, yearcode, installment_month, installment_year) DO UPDATE SET
            paid_amount = EXCLUDED.paid_amount, paid_date = EXCLUDED.paid_date, narration = EXCLUDED.narration
         ${keepCounterPayment ? `WHERE COALESCE(rd_installment_ledger.paid_amount, 0) = 0 OR rd_installment_ledger.narration LIKE 'Collected via demand%'` : ''}`,
        [mbno, rd.yearcode, month, year, rd.dueDate, rd.expected, amount, narration]);
}
