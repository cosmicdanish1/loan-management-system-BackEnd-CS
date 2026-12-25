import { AgreementData, AgreementLayout } from '../../loan/services-v2/reagreement/reagreement-agreement.layout';
import { EligibilityStatus } from '../../loan/services-v2/loan-eligibility.service';
import { dateOnly, money } from './member-view.mappers';

/**
 * Response allow-lists of insurance, surety, early closure, borrow and loan papers (ES-223 rule): a field that is not named here
 * cannot reach a phone.
 */

/** The names the desktop uses. ELN is the loan against the member's own RD, ALN the emergency loan. */
const DESKTOP_LOAN_NAMES: Record<string, string> = { RLN: 'Regular loan', ALN: 'Emergency loan', ELN: 'Loan against RD' };
export const desktopLoanName = (type: string): string => DESKTOP_LOAN_NAMES[type.trim().toUpperCase()] ?? type;

// ───────────── group insurance ─────────────

export interface PremiumRow {
  day: string;
  amount: string;
  /** only when the desktop's Group Insurance window made the posting */
  fy_start: string | null;
  fy_end: string | null;
  months: number | null;
}

/** The part of the year the member paid for: a member who joined in the year pays for the last `months` months of it. */
function paidPeriod(r: PremiumRow): { from: string | null; until: string | null } {
  if (!r.fy_start || !r.fy_end || !r.months) return { from: null, until: null };
  const [y, m] = r.fy_end.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - Number(r.months), 1)).toISOString().slice(0, 10);
  return { from: first > r.fy_start ? first : r.fy_start, until: r.fy_end };
}

export const toPremium = (r: PremiumRow) => ({ paidOn: r.day, amount: money(r.amount), ...paidPeriod(r) });

// ───────────── loans where I am surety ─────────────

/** The ONLY answer that names another member: name, kind of loan, paid on time. Nothing else without the owner's decision. */
export const toSuretyLoan = (r: { name: string; loantype: string }, onTime: boolean | null) => ({
  borrowerName: r.name,
  loanType: r.loantype.trim().toUpperCase(),
  loanTypeName: desktopLoanName(r.loantype),
  onTime,
});

// ───────────── early closure ─────────────

export const toClosureQuote = (loan: { loanType: string; caseNo: string }, q: any) => ({
  loan: { loanType: loan.loanType, caseNo: loan.caseNo, loanTypeName: desktopLoanName(loan.loanType) },
  onDay: dateOnly(q.closureDate),
  principal: money(q.outstandingPrincipal),
  interest: money(q.closureInterest),
  penalty: money(q.penalInterest),
  total: money(q.finalClosureAmount),
});

// ───────────── how much can I borrow ─────────────

export type BorrowReason = 'RETIRED' | 'APPLICATION_OPEN' | 'LIMIT_REACHED' | 'NO_FREE_RD';

/**
 * The largest new loan the desktop's rules allow, from its own answer for an amount of 0. null = the rule is switched off for this
 * loan type, so there is no figure. The caller asks the desktop once more with the result before showing it.
 */
export function largestLoan(s: EligibilityStatus): number | null {
  if (!s.ruleApplies) return null;
  if (s.rdBacked) return s.maxLoanAmount ?? 0;
  let room = s.maxLimit - s.existingOutstanding - (s.sanctionedNotPaid ?? 0);
  if (s.shortfallMode === 'BLOCK') {
    if (s.rdPct > 0) room = Math.min(room, (s.currentRd * 100) / s.rdPct - s.existingOutstanding);
    if (s.sharePct > 0) room = Math.min(room, (s.currentShare * 100) / s.sharePct - s.existingOutstanding);
  }
  return Math.max(0, Math.floor(room + 1e-6));
}

export const borrowNo = (loanType: string, reason: BorrowReason | null) => ({
  loanType,
  loanTypeName: desktopLoanName(loanType),
  status: reason ? ('NOT_NOW' as const) : ('ASK_OFFICE' as const),
  reason,
  amount: null,
  alreadyUsed: null,
  keptForRd: null,
  keptForShares: null,
  youReceive: null,
});

export const borrowYes = (loanType: string, s: EligibilityStatus) => {
  const kept = s.shortfallMode !== 'IGNORE';
  return {
    loanType,
    loanTypeName: desktopLoanName(loanType),
    status: 'POSSIBLE' as const,
    reason: null,
    amount: money(s.loanAmount),
    alreadyUsed: money(s.rdBacked ? s.lockedRd : s.existingOutstanding + (s.sanctionedNotPaid ?? 0)),
    keptForRd: money(kept ? s.rdShortfall : 0),
    keptForShares: money(kept ? s.shareShortfall : 0),
    youReceive: money(s.netDisbursement),
  };
};

// ───────────── loan papers ─────────────

export const toPaper = (r: { id: string; agreed_on: unknown }) => ({ id: String(r.id), kind: 'NEW_AGREEMENT' as const, agreedOn: dateOnly(r.agreed_on) });

const COPY_NOTE = [
  'MEMBER COPY - NOT SIGNED',
  'The signed agreement, with the names of the sureties, is kept at the society office.',
];

/**
 * The member's own copy of a saved re-agreement: the same terms, without what belongs to others. The saved PDF itself is never used,
 * because it shows signatures and the names and member numbers of the sureties. The reason (free text of the staff) stays out too.
 */
export const forMemberCopy = (d: AgreementData): AgreementData => ({ ...d, status: 'FINAL', sureties: [], reason: '', voucherNo: null });

export function memberCopyLayout(l: AgreementLayout): AgreementLayout {
  const title = l.lines.findIndex((x) => x.trim() === 'LOAN RE-AGREEMENT');
  const signatures = Math.min(...l.signatureSlots.map((s) => s.lineIndex));
  const footer = l.lines.map((x) => /^-+$/.test(x)).lastIndexOf(true);
  // An unknown layout is refused rather than sent with something in it that should have been left out.
  if (title < 0 || !Number.isFinite(signatures) || footer < signatures) throw new Error('The agreement layout is not the expected one');
  const centred = COPY_NOTE.map((t) => ' '.repeat(Math.max(0, Math.floor((l.lines[footer].length - t.length) / 2))) + t);
  const lines = [...l.lines.slice(0, title + 1), ...centred, ...l.lines.slice(title + 1, signatures), ...l.lines.slice(footer)];
  return { lines: lines.map((x) => x.replace('Copy of record', 'Member copy')), signatureSlots: [] };
}
