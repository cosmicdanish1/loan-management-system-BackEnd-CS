/**
 * ES-876: one rule for "what does a head's opening balance mean once a financial year has been closed".
 *
 * Before any year is closed, headmaster.op_bal is the GENESIS opening balance and every balance is
 *     op_bal + (all ledger rows up to the date).
 * P&L Year End then rewrites op_bal of every asset / liability / reserve head to its closing balance at the end of the
 * closed year (and zeroes income / expense). From then on op_bal ALREADY contains the ledger up to that day, so the
 * readers must add only the ledger rows AFTER it. The closed year's end date is the CARRY DATE (C):
 *
 *   as-on date D after C (or no year closed yet, C is null):
 *       balance = op_bal + movement of ledger rows in (C, D]                   (all rows <= D when C is null)
 *   as-on date D on or before C (a date inside a closed year, the last day of it included), rebuilt backwards so a report for a past date does not change:
 *       asset / liability / reserve head:  balance = op_bal - movement(<= C) - priorProfit(L1006 only) + movement(<= D)
 *       income / expense head:             balance = movement(<= D)             (their genesis opening balance was zeroed)
 *   where "movement" is credit - debit for a credit-normal head and debit - credit for a debit-normal one, and
 *   priorProfit is the profit of every closed year, which P&L Year End moved into the reserve head L1006.
 *
 * Every reader of head balances goes through these fragments (head-balances.sql.ts, day-end-snapshot.ts and the cash
 * opening in ledger-types.ts / day-end.service.ts) so they can not drift apart again.
 */

/**
 * The yearend dates are stored with different times of day: the first year at 05:30 (IST midnight written as a UTC time),
 * a year created by P&L Year End at 00:00, and a UTC instant of IST midnight would read 18:30 of the day before. Adding 6 hours
 * before taking the date gives the intended calendar day for all of them (00:00 and 05:30 stay on the day, 18:30 moves to the
 * next day), so a comparison by DATE no longer drops the first day of a year the way "trans_date >= start_date" did.
 */
export const FY_DATE = (column: string): string => `((${column} + interval '6 hours')::date)`;

/** Heads with an Income/Expense pflag that never take part in the P&L Year End profit (see financial-year.service.ts). */
export const PL_YEAR_END_EXCLUDED_HEAD_CODES = ['E1030'];

/** The reserve head that receives each closed year's profit. */
export const RESERVE_FUND_HEAD_CODE = 'L1006';

/** Last day of the latest CLOSED financial year, or NULL when no year has been closed yet. */
export const CARRY_DATE_SQL = `(SELECT MAX(${FY_DATE('end_date')}) FROM yearend WHERE closed_at IS NOT NULL)`;

const excludedList = PL_YEAR_END_EXCLUDED_HEAD_CODES.map((c) => `'${c}'`).join(', ');

/**
 * Profit of every CLOSED year (income closing - expense closing, from the year-end archive, the same sum P&L Year End
 * used). It sits in L1006's opening balance, so a report for a date inside a closed year takes it back out.
 */
export const PRIOR_PROFIT_SQL = `(
  SELECT COALESCE(SUM(CASE WHEN hm.pflag = 'I' THEN yh.closing_bal WHEN hm.pflag = 'E' THEN -yh.closing_bal ELSE 0 END), 0)
    FROM yearend_head yh
    JOIN headmaster hm ON hm.code = yh.head_code
    JOIN yearend y ON y.yearcode = yh.yearcode
   WHERE y.closed_at IS NOT NULL AND hm.code NOT IN (${excludedList})
)`;

export interface CarryOptions {
  /** override for tests */
  carryDateSql?: string;
}

/**
 * Cash In Hand (A1001) position BEFORE the date in `dateParam`, from the ledger. Same rule as above for the single head
 * A1001 (debit-normal asset): after a close the opening balance already holds everything up to C.
 * Returns one row with `balance`.
 */
export const cashLedgerOpeningSql = (dateParam = '$1', o: CarryOptions = {}): string => {
  const C = o.carryDateSql ?? CARRY_DATE_SQL;
  const base = `COALESCE((SELECT CAST(op_bal AS numeric) FROM headmaster WHERE code = 'A1001' LIMIT 1), 0)`;
  return `
    SELECT CASE WHEN ${C} IS NULL OR (${dateParam}::date - 1) >= ${C}
      THEN (
        SELECT COALESCE(SUM(CASE WHEN trans_type IN ('DR', 'P') THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) -
               COALESCE(SUM(CASE WHEN trans_type IN ('CR', 'R') THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) +
               ${base}
          FROM ledger
         WHERE trans_date::date < ${dateParam}::date AND code = 'A1001' AND (${C} IS NULL OR trans_date::date > ${C})
      )
      ELSE (
        SELECT ${base} - (
               COALESCE(SUM(CASE WHEN trans_type IN ('DR', 'P') THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) -
               COALESCE(SUM(CASE WHEN trans_type IN ('CR', 'R') THEN CAST(trans_amt AS numeric) ELSE 0 END), 0))
          FROM ledger
         WHERE code = 'A1001' AND trans_date::date >= ${dateParam}::date AND trans_date::date <= ${C}
      )
    END AS balance`;
};

/** The same position from the cash book (tblcashbook, cash only): opening balance of A1001 + receipts - payments before the date. */
export const cashBookOpeningSql = (dateParam = '$1', o: CarryOptions = {}): string => {
  const C = o.carryDateSql ?? CARRY_DATE_SQL;
  const base = `COALESCE((SELECT CAST(op_bal AS numeric) FROM headmaster WHERE code = 'A1001' LIMIT 1), 0)`;
  return `
    SELECT CASE WHEN ${C} IS NULL OR (${dateParam}::date - 1) >= ${C}
      THEN (
        SELECT COALESCE(SUM(COALESCE(rcash,0)) - SUM(COALESCE(pcash,0)), 0) + ${base}
          FROM tblcashbook
         WHERE trans_date::date < ${dateParam}::date AND (${C} IS NULL OR trans_date::date > ${C})
      )
      ELSE (
        SELECT ${base} - COALESCE(SUM(COALESCE(rcash,0)) - SUM(COALESCE(pcash,0)), 0)
          FROM tblcashbook
         WHERE trans_date::date >= ${dateParam}::date AND trans_date::date <= ${C}
      )
    END AS balance`;
};
