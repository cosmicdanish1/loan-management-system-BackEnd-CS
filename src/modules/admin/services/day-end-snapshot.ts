/**
 * Day-End head-balance snapshot (ES-698).
 *
 * The legacy Day-End saves the closing balance of every head into DAILY_GL_HISTORY. This does the same, but as an
 * AUDIT COPY: every report still calculates from the ledger, so the figures stay exact. The snapshot lets us see later
 * whether a closed day was changed behind the app's back (a backdated or edited posting).
 *
 * Balance convention: debit positive. Head opening balance (liability, income and reserve heads, pflag L / I / R, are credit
 * balances so they count negative) + debits - credits up to and including the day. The legacy history signs liabilities and
 * income the other way round, so the two are never compared with each other. The opening balances of all heads add up to 1
 * rupee, so the total of a snapshot is a trial-balance check: it should be close to 0.
 *
 * Drift check: the PREVIOUS snapshot is compared with the same day recalculated from the ledger now. A head that
 * differs was changed after that day closed.
 */
export type SnapshotQuery = (sql: string, params?: any[]) => Promise<any>;

export interface SnapshotDrift { code: string; headName: string; stored: number; ledger: number; difference: number }

export interface SnapshotResult {
  date: string;
  heads: number;
  total: number;
  previousDate: string | null;
  drift: SnapshotDrift[];
  skipped?: boolean;
  message?: string;
}

export const ENSURE_SNAPSHOT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS day_end_head_snapshot (
    snapshot_date date NOT NULL,
    code varchar(20) NOT NULL,
    head_name varchar(200),
    balance numeric(18,2) NOT NULL,
    process_id integer,
    taken_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (snapshot_date, code)
  )`;

/** Head balances from the ledger as at the end of the day: opening balance + debits - credits (debit positive). */
export const HEAD_BALANCES_SQL = `
  SELECT h.code,
         h.head_name,
         ROUND((CASE WHEN h.pflag IN ('L', 'I', 'R') THEN -1 ELSE 1 END) * COALESCE(CAST(h.op_bal AS numeric), 0) + COALESCE(l.net, 0), 2) AS balance
    FROM headmaster h
    LEFT JOIN (
      SELECT code,
             SUM(CASE WHEN trans_type IN ('DR', 'P') THEN CAST(trans_amt AS numeric)
                      WHEN trans_type IN ('CR', 'R') THEN -CAST(trans_amt AS numeric)
                      ELSE 0 END) AS net
        FROM ledger
       WHERE trans_date::date <= $1::date
       GROUP BY code
    ) l ON l.code = h.code
   WHERE h.code IS NOT NULL AND TRIM(h.code) <> ''`;

/** A Date is a LOCAL midnight (the Day-End date), so its calendar day is read with local parts: toISOString() would give the day before on an IST server. */
export const dateText = (d: Date | string): string => {
  if (typeof d === 'string') return d.slice(0, 10);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const money = (v: any): number => Math.round((parseFloat(v) || 0) * 100) / 100;

export async function takeHeadSnapshot(query: SnapshotQuery, processDate: Date | string, processId?: number): Promise<SnapshotResult> {
  const date = dateText(processDate);
  await query(ENSURE_SNAPSHOT_TABLE_SQL);

  // 1. drift of the previous snapshot (the latest one before this day)
  const prev = await query(`SELECT MAX(snapshot_date) AS d FROM day_end_head_snapshot WHERE snapshot_date < $1::date`, [date]);
  const previousDate: string | null = prev?.[0]?.d ? dateText(prev[0].d) : null;
  const drift: SnapshotDrift[] = [];
  if (previousDate) {
    const stored = await query(`SELECT code, head_name, balance FROM day_end_head_snapshot WHERE snapshot_date = $1::date`, [previousDate]);
    const nowRows = await query(HEAD_BALANCES_SQL, [previousDate]);
    const nowByCode = new Map<string, number>(nowRows.map((r: any) => [String(r.code), money(r.balance)]));
    for (const s of stored) {
      const ledger = nowByCode.get(String(s.code)) ?? 0;
      const was = money(s.balance);
      if (Math.abs(ledger - was) >= 0.01) {
        drift.push({ code: String(s.code), headName: String(s.head_name ?? ''), stored: was, ledger, difference: money(ledger - was) });
      }
    }
  }

  // 2. write this day's snapshot (a re-run for the same day replaces it)
  const rows = await query(HEAD_BALANCES_SQL, [date]);
  await query(`DELETE FROM day_end_head_snapshot WHERE snapshot_date = $1::date`, [date]);
  for (const r of rows) {
    await query(
      `INSERT INTO day_end_head_snapshot (snapshot_date, code, head_name, balance, process_id) VALUES ($1::date, $2, $3, $4, $5)`,
      [date, String(r.code), r.head_name ?? null, money(r.balance), processId ?? null],
    );
  }

  return {
    date,
    heads: rows.length,
    total: money(rows.reduce((s: number, r: any) => s + money(r.balance), 0)),
    previousDate,
    drift,
  };
}

/** Reads a saved snapshot, with the head names. */
export async function readHeadSnapshot(query: SnapshotQuery, date: string): Promise<Array<{ code: string; headName: string; balance: number }>> {
  await query(ENSURE_SNAPSHOT_TABLE_SQL);
  const rows = await query(
    `SELECT code, head_name, balance FROM day_end_head_snapshot WHERE snapshot_date = $1::date ORDER BY code`, [dateText(date)]);
  return rows.map((r: any) => ({ code: String(r.code), headName: String(r.head_name ?? ''), balance: money(r.balance) }));
}
