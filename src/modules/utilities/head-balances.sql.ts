import { CARRY_DATE_SQL, PRIOR_PROFIT_SQL, RESERVE_FUND_HEAD_CODE } from './carry-forward.sql';

/**
 * ES-48: head balances computed live from the ledger.
 *
 * The `balancesheet` table was a snapshot that nothing kept up to date, so the Head screen,
 * the Balance Sheet and the year-end transfer showed stale numbers. Every reader now selects
 * from this query instead, and "Build Tree" just persists the same rows.
 *
 * One row per posting head (each head's OWN movement, no roll-up; screens add parents up):
 *  - opening_balance: stored negative for credit-normal heads (L / I), positive for A / E
 *  - debit / credit:  ledger movement counted for the date (see below)
 *  - closingbalance:  natural-side balance (opening +/- movement)
 * A head is included when it has no child heads, or when it has an opening balance or ledger
 * postings of its own (e.g. I1002 "INTT FROM MEMBER", which is now also the parent of the
 * per-loan-type interest heads). The root (M1000) and section roots (pflag R) are excluded.
 *
 * ES-876: after a financial year is closed, op_bal already holds everything up to the close, so only the ledger rows
 * AFTER the closed year are counted; a date inside a closed year is rebuilt backwards from op_bal. The rule, with
 * the algebra, is in carry-forward.sql.ts. With no closed year the result is exactly what it was before ES-876.
 */
export interface HeadBalancesOptions {
  /** 1-based number of the query parameter that holds the as-on date; omit for "up to now" */
  asOnParam?: number;
  /** every head in headmaster (year-end archive) instead of only the posting heads the screens show */
  allHeads?: boolean;
  /** SQL condition (alias hm) that is true for a credit-normal head; default: code starts with L or I */
  creditExpr?: string;
  /** SQL condition (alias hm) that is true for an income or expense head; default: code starts with I or E */
  incomeExpenseExpr?: string;
  /** overrides for tests */
  carryDateSql?: string;
  priorProfitSql?: string;
}

export const buildHeadBalancesSelect = (o: HeadBalancesOptions = {}): string => {
  const C = o.carryDateSql ?? CARRY_DATE_SQL;
  const PRIOR = o.priorProfitSql ?? PRIOR_PROFIT_SQL;
  const CR = o.creditExpr ?? `(hm.code LIKE 'L%' OR hm.code LIKE 'I%')`;
  const IE = o.incomeExpenseExpr ?? `(hm.code LIKE 'I%' OR hm.code LIKE 'E%')`;
  const D = o.asOnParam ? `$${o.asOnParam}::date` : null;
  const rowDate = 'trans_date::date';
  // a date on or before the carry date: the balance of a closed year is rebuilt backwards
  const hist = D ? `(${C} IS NOT NULL AND ${D} <= ${C})` : 'false';
  // which ledger rows count as this head's movement
  const win = D
    ? `CASE WHEN ${hist} THEN ${rowDate} <= ${D} ELSE (${C} IS NULL OR ${rowDate} > ${C}) AND ${rowDate} <= ${D} END`
    : `(${C} IS NULL OR ${rowDate} > ${C})`;
  const headFilter = o.allHeads
    ? ''
    : `
  WHERE hm.code <> 'M1000'
    AND COALESCE(hm.pflag, '') <> 'R'
    AND hm.parent_code IS NOT NULL
    AND hm.parent_code NOT IN ('', '0')
    AND (
      NOT EXISTS (SELECT 1 FROM headmaster child WHERE child.parent_code = hm.code)
      OR COALESCE(hm.op_bal, 0) <> 0
      OR COALESCE(lag.n_win, 0) > 0
    )`;
  return `
  SELECT
    x.head_code, x.parent_code, x.head_name, x.pflag,
    CASE WHEN x.is_cr THEN -x.op_eff ELSE x.op_eff END AS opening_balance,
    x.total_dr AS debit,
    x.total_cr AS credit,
    CASE WHEN x.is_cr THEN x.op_eff + x.total_cr - x.total_dr
         ELSE x.op_eff + x.total_dr - x.total_cr END AS closingbalance,
    CASE WHEN NOT x.is_cr
         THEN GREATEST(0, x.op_eff + x.total_dr - x.total_cr)
         ELSE 0 END AS closingbal_db,
    CASE WHEN x.is_cr
         THEN GREATEST(0, x.op_eff + x.total_cr - x.total_dr)
         ELSE 0 END AS closing_cr,
    x.maincd
  FROM (
    SELECT
      hm.code        AS head_code,
      hm.parent_code AS parent_code,
      hm.head_name   AS head_name,
      hm.pflag       AS pflag,
      (${CR})        AS is_cr,
      COALESCE(lag.total_dr, 0) AS total_dr,
      COALESCE(lag.total_cr, 0) AS total_cr,
      -- the opening balance that makes  opening + movement = closing  for the date asked
      CASE WHEN ${hist} AND ${IE} THEN 0
           WHEN ${hist} THEN COALESCE(hm.op_bal, 0)
                - (CASE WHEN ${CR} THEN COALESCE(lag.cr_c, 0) - COALESCE(lag.dr_c, 0)
                        ELSE COALESCE(lag.dr_c, 0) - COALESCE(lag.cr_c, 0) END)
                - (CASE WHEN hm.code = '${RESERVE_FUND_HEAD_CODE}' THEN ${PRIOR} ELSE 0 END)
           ELSE COALESCE(hm.op_bal, 0) END AS op_eff,
      CASE WHEN hm.code LIKE 'L%' THEN 1
           WHEN hm.code LIKE 'A%' THEN 2
           WHEN hm.code LIKE 'I%' THEN 3
           WHEN hm.code LIKE 'E%' THEN 4
           ELSE 2 END AS maincd
    FROM headmaster hm
    LEFT JOIN (
      -- Sum per (head, trans_type) first, then read the DR/CR kind from the few distinct trans_type values. Same totals as
      -- normalising trans_type on every ledger row (that needed UPPER/TRIM on 1.6M rows, most of the time of this query).
      SELECT code,
        SUM(CASE WHEN UPPER(TRIM(t)) IN ('DR', 'P') THEN s ELSE 0 END) AS total_dr,
        SUM(CASE WHEN UPPER(TRIM(t)) IN ('CR', 'R') THEN s ELSE 0 END) AS total_cr,
        SUM(CASE WHEN UPPER(TRIM(t)) IN ('DR', 'P') THEN sc ELSE 0 END) AS dr_c,
        SUM(CASE WHEN UPPER(TRIM(t)) IN ('CR', 'R') THEN sc ELSE 0 END) AS cr_c,
        SUM(n) AS n_win
      FROM (
        SELECT code, trans_type AS t,
          SUM(trans_amt::numeric) FILTER (WHERE ${win}) AS s,
          SUM(trans_amt::numeric) FILTER (WHERE ${C} IS NOT NULL AND ${rowDate} <= ${C}) AS sc,
          COUNT(*) FILTER (WHERE ${win}) AS n
        FROM ledger
        GROUP BY code, trans_type
      ) per_type
      GROUP BY code
    ) lag ON lag.code = hm.code${headFilter}
  ) x
`;
};

/** The same query for an as-on date held in query parameter $paramIndex. */
export const HEAD_BALANCES_SELECT_AS_ON = (paramIndex: number) => buildHeadBalancesSelect({ asOnParam: paramIndex });

export const HEAD_BALANCES_SELECT = buildHeadBalancesSelect();
