/**
 * Ledger row types. The migrated ledger holds 'CR' / 'DR' (new) and the legacy 'R' / 'P' side by side.
 * The rest of the application reads 'R' as a credit and 'P' as a debit (member ledger, day book, loan position,
 * deposit reports), so every report uses the same rule (ES-424).
 */
export const DEBIT_TYPES_SQL = "('DR', 'P')";
export const CREDIT_TYPES_SQL = "('CR', 'R')";
/**
 * The Cash-In-Hand (A1001) position BEFORE a date, the one figure every daily report starts from: the head's own
 * opening balance (HeadMaster.op_bal, 1,78,940 in the legacy and in ours) plus every ledger debit minus credit before the
 * date. The legacy's stored Day-End history is exactly this sum in its first months (checked 2019-11-01 and 2020-03-31).
 * `dateParam` is the query parameter that holds the report date (default $1). Returns one row with `balance`.
 */
export const cashOpeningSql = (dateParam = '$1'): string => `
    SELECT COALESCE(SUM(CASE WHEN trans_type IN ${"('DR', 'P')"} THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) -
           COALESCE(SUM(CASE WHEN trans_type IN ${"('CR', 'R')"} THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) +
           COALESCE((SELECT CAST(op_bal AS numeric) FROM headmaster WHERE code = 'A1001' LIMIT 1), 0) AS balance
      FROM ledger
     WHERE trans_date::date < ${dateParam}::date AND code = 'A1001'`;
export const isDebitType = (t: unknown): boolean => t === 'DR' || t === 'P';
export const isCreditType = (t: unknown): boolean => t === 'CR' || t === 'R';

/** A calendar date as sent by the screens: YYYY-MM-DD (or an ISO timestamp starting with it) that really exists. */
export function isRealDate(value: unknown): boolean {
  if (typeof value !== 'string' && !(value instanceof Date)) return false;
  const text = value instanceof Date ? value.toISOString() : value;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text.trim());
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
