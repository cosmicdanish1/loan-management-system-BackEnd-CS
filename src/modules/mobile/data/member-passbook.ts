/**
 * ES-915: the desktop's member ledger also lists the other side of every voucher (cash, bank, the society's income), and
 * gives a running balance only for loans. A member sees their own accounts only, each with its own balance and totals.
 */
const DEPOSITS: Record<string, string> = {
  L1001: 'SHARE VALUE',
  L1004: 'COMPULSORY DEPOSIT',
  L1002: 'FAMILY RELIEF SCHEME (FRS 1)',
  L1045: 'FAMILY RELIEF SCHEME (FRS 2)',
  A001: 'SAVINGS',
  A003: 'FIXED DEPOSIT',
};
const LOANS: Record<string, string> = { A1002: 'REGULAR LOAN', A1047: 'EMERGENCY LOAN' };

export interface PassbookAccount {
  head: string;
  opening: number;
  debit: number;
  credit: number;
  /** Money held for a deposit account, money still owed for a loan. */
  closing: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function toPassbook(report: { entries: any[]; openingByCode?: Record<string, number> }) {
  const openings = report.openingByCode ?? {};
  const own = report.entries.filter((e) => DEPOSITS[e.code] || LOANS[e.code]);
  const codes = [...Object.keys(DEPOSITS), ...Object.keys(LOANS)].filter(
    (code) => own.some((e) => e.code === code) || (DEPOSITS[code] && round2(openings[code] || 0) !== 0),
  );

  const entries: any[] = [];
  const accounts: PassbookAccount[] = codes.map((code) => {
    const loan = !!LOANS[code];
    const rows = own.filter((e) => e.code === code).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    const named = rows.find((e) => e.accountHead && e.accountHead !== 'Unknown Head');
    const head: string = named?.accountHead ?? DEPOSITS[code] ?? LOANS[code];
    // the report counts a loan as negative: the member reads what is owed
    const opening = round2((loan ? -1 : 1) * (openings[code] || 0)) + 0; // + 0: never "-0.00"
    let running = opening;
    for (const e of rows) {
      // a loan grows with a debit, a deposit with a credit (the report's own loan balance is per day, not per row)
      running = round2(running + (loan ? e.debit - e.credit : e.credit - e.debit));
      entries.push({ ...e, accountHead: head, balance: running });
    }
    return {
      head,
      opening,
      debit: round2(rows.reduce((n, e) => n + e.debit, 0)),
      credit: round2(rows.reduce((n, e) => n + e.credit, 0)),
      closing: running,
    };
  });

  entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()); // stable: the order within an account stays
  return {
    entries,
    accounts,
    totalDebit: round2(accounts.reduce((n, a) => n + a.debit, 0)),
    totalCredit: round2(accounts.reduce((n, a) => n + a.credit, 0)),
  };
}
