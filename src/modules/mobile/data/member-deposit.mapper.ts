import { dateOnly, money } from './member-view.mappers';

/**
 * Allow-list for GET /mobile/deposits/recurring (same rule as member-view.mappers.ts: a field that is not named here cannot
 * reach a phone). Left out on purpose: who decided the interest and why, staff names, narrations, voucher numbers, the
 * payment pattern verdict and the loan lien.
 */

/** The parts used of RdInterestCalculationService.explain (the desktop RD/CD Interest window). */
export interface RdYearSource {
  fyStart: string;
  fyEnd: string;
  rate: number;
  months: Array<{ dueDate: string; paidDate: string | null; amount: number; status: string }>;
  totals: { totalAllowed: number; totalDenied: number };
  decision: { effective: string; needsDecision: boolean };
  closed: { totalInterestCredited: number | null } | null;
}

/** The parts used of RdRepaymentService.getPendingInstallments (the desktop RD/CD Repayment window). */
export interface RdDueSource {
  dueDate: unknown;
  expectedAmount: number;
  paidAmount: number;
  status: string;
}

export interface RecurringDepositSource {
  /** the Day-End working date, YYYY-MM-DD */
  asOf: string;
  balance: number;
  /** 0 = the office has not set a monthly amount */
  monthlyAmount: number;
  year: RdYearSource;
  dues: RdDueSource[];
}

/** PROCESSING = the salary deduction file is in, but the office has not posted it to the books yet. */
export type RdMonthStatus = 'PAID' | 'PARTIAL' | 'PROCESSING' | 'UPCOMING' | 'OVERDUE';

export interface RdMonth {
  dueDate: string;
  amount: string | null;
  paid: string;
  paidOn: string | null;
  status: RdMonthStatus;
}

function toMonth(due: RdDueSource, src: RecurringDepositSource): RdMonth | null {
  const dueDate = dateOnly(due.dueDate) as string;
  const entries = src.year.months.filter((m) => m.dueDate.slice(0, 7) === dueDate.slice(0, 7));
  const received = entries.filter((m) => m.status === 'ON_TIME' || m.status === 'LATE');
  const expected = Number(due.expectedAmount) || 0;

  if (received.length > 0) {
    const paid = received.reduce((sum, m) => sum + m.amount, 0);
    // No instalment row = a payroll deposit that is only in the ledger: the desktop counts it as the full instalment.
    const hasRow = Number(due.paidAmount) > 0;
    return {
      dueDate,
      amount: money(hasRow ? expected : paid),
      paid: money(paid),
      paidOn: received.map((m) => dateOnly(m.paidDate)).sort().pop() ?? null,
      status: hasRow && due.status === 'PARTIAL' ? 'PARTIAL' : 'PAID',
    };
  }

  const waiting = entries.filter((m) => m.status === 'NOT_POSTED');
  if (waiting.length > 0) {
    return { dueDate, amount: money(waiting.reduce((sum, m) => sum + m.amount, 0)), paid: money(0), paidOn: null, status: 'PROCESSING' };
  }

  // After the year is closed the counter refuses payments for it, so nothing more is due in it.
  if (src.year.closed) return null;
  const missed = entries.some((m) => m.status === 'MISSED');
  if (expected <= 0 && !missed) return null; // the office expected nothing for this month (for example before the member began)
  const amount = expected > 0 ? expected : src.monthlyAmount;
  return {
    dueDate,
    amount: amount > 0 ? money(amount) : null,
    paid: money(0),
    paidOn: null,
    status: dueDate < src.asOf ? 'OVERDUE' : 'UPCOMING', // the same test as the loan schedule
  };
}

/** The interest the year end would add now, or did add. Always the desktop's own figure. */
function toInterest(y: RdYearSource) {
  const ratePercent = String(Number(y.rate));
  if (y.closed) {
    const credited = y.closed.totalInterestCredited; // a year closed without a stored figure is "not known", never 0
    return { ratePercent, amount: credited === null ? null : money(credited), status: 'CREDITED' as const };
  }
  return {
    ratePercent,
    amount: money(y.decision.effective === 'ALLOW' ? y.totals.totalAllowed : y.totals.totalDenied),
    // While the office still has to decide about late instalments, the desktop uses the lower figure.
    status: y.decision.needsDecision ? ('UNDER_REVIEW' as const) : ('ESTIMATE' as const),
  };
}

/** null = the member has no recurring deposit: no balance, no monthly amount and no month this year. */
export function toRecurringDeposit(src: RecurringDepositSource) {
  const months = src.dues
    .map((d) => toMonth(d, src))
    .filter((m): m is RdMonth => m !== null)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  if (Number(money(src.balance)) === 0 && !(src.monthlyAmount > 0) && months.length === 0) return null;
  return {
    balance: money(src.balance),
    monthlyAmount: src.monthlyAmount > 0 ? money(src.monthlyAmount) : null,
    year: { from: src.year.fyStart, to: src.year.fyEnd },
    paidThisYear: money(months.reduce((sum, m) => sum + parseFloat(m.paid), 0)),
    interest: toInterest(src.year),
    months,
  };
}
