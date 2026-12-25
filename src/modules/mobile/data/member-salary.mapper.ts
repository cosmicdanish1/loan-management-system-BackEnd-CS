import { dateOnly, money } from './member-view.mappers';

/**
 * Allow-list for GET /mobile/salary-deductions (same rule as member-view.mappers.ts: a field that is not named here cannot reach a
 * phone). Only what the society asked the member's office to take. The pay itself is never read, and nothing here allows
 * working it out. Left out on purpose: office, voucher numbers and staff names.
 */

export const SALARY_MONTHS = 12;

export interface DemandRow {
  year: number;
  month: number;
  total: unknown;
  balance: unknown;
  posted: boolean;
  posted_on: string | null;
  /** short_recovery_adjustment: given up by the office, so it lowers the balance although no money came */
  written_off: unknown;
  /** settled by a Demand Receipt at the counter, so not from the salary */
  at_counter: boolean;
  rln: unknown;
  rln_interest: unknown;
  aln: unknown;
  aln_interest: unknown;
  eln: unknown;
  eln_interest: unknown;
  mln: unknown;
  mln_interest: unknown;
  deposit: unknown;
  frs1: unknown;
  frs2: unknown;
  shares: unknown;
}

/** What the month's deduction paid on each loan (loan_repayment_ledger, source DEMAND). */
export interface DemandRepayment {
  year: number;
  month: number;
  loantype: string;
  caseno: string;
  amount: unknown;
}

export interface MemberLoan {
  loantype: string;
  caseno: string;
  /** YYYY-MM-DD */
  given_on: string | null;
  /** still running: a balance, and not merged into another loan */
  running: boolean;
}

/** WAITING = asked, not posted yet; NOT_RECORDED = never posted although its time is over. */
export type SalaryStatus = 'WAITING' | 'RECEIVED' | 'SHORT' | 'NOT_RECORDED';
export type SalaryPartKind = 'LOAN' | 'LOAN_INTEREST' | 'DEPOSIT' | 'FRS1' | 'FRS2' | 'SHARES' | 'OTHER';

export interface SalaryPart {
  kind: SalaryPartKind;
  loanType: string | null;
  caseNo: string | null;
  amount: string;
}

export interface SalaryMonth {
  month: string;
  asked: string;
  received: string | null;
  receivedOn: string | null;
  status: SalaryStatus;
  parts: SalaryPart[];
  missing: { amount: string; cameOn: string | null } | null;
}

const toPaise = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const fromPaise = (p: number): string => money(p / 100);
export const monthIndex = (year: number, month: number): number => Number(year) * 12 + Number(month) - 1;
const firstOf = (i: number): string => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`;

type Part = { kind: SalaryPartKind; loanType: string | null; caseNo: string | null; paise: number };
const LOAN_TYPES = ['RLN', 'ALN', 'ELN', 'MLN'] as const;

/** The loan a deduction of this type was for, only when no other loan can be meant. */
function onlyLoan(type: string, row: DemandRow, loans: MemberLoan[]): { loanType: string; caseNo: string | null } {
  const after = firstOf(monthIndex(row.year, row.month) + 1);
  const of = (t: string) => loans.filter((l) => l.loantype === t && (row.posted || l.running) && (!l.given_on || l.given_on < after));
  let kind = type;
  // The desktop puts the instalment of an emergency loan in the column of the additional loan.
  if (type === 'ALN' && !loans.some((l) => l.loantype === 'ALN') && of('ELN').length > 0) kind = 'ELN';
  const found = of(kind);
  return { loanType: kind, caseNo: found.length === 1 ? found[0].caseno : null };
}

function loanParts(row: DemandRow, repayments: DemandRepayment[], loans: MemberLoan[]): Part[] {
  const principal = { RLN: toPaise(row.rln), ALN: toPaise(row.aln), ELN: toPaise(row.eln), MLN: toPaise(row.mln) };
  const interest = { RLN: toPaise(row.rln_interest), ALN: toPaise(row.aln_interest), ELN: toPaise(row.eln_interest), MLN: toPaise(row.mln_interest) };
  const total = LOAN_TYPES.reduce((sum, t) => sum + principal[t] + interest[t], 0);
  if (total <= 0) return [];

  // Posted: the loan accounts say exactly which case got what. Used only when it adds up to the deduction.
  const byCase = new Map<string, Part>();
  for (const r of repayments) {
    const key = `${r.loantype}-${r.caseno}`;
    const p = byCase.get(key) ?? { kind: 'LOAN' as const, loanType: r.loantype, caseNo: r.caseno, paise: 0 };
    p.paise += toPaise(r.amount);
    byCase.set(key, p);
  }
  const booked = [...byCase.values()].filter((p) => p.paise > 0);
  if (booked.length > 0 && booked.reduce((s, p) => s + p.paise, 0) === total) return booked;

  // Otherwise the demand itself. The desktop keeps the interest of ALL loans in the regular-loan column, so it belongs to a loan
  // only when there is a single one; else it stands on its own.
  const withPrincipal = LOAN_TYPES.filter((t) => principal[t] > 0);
  const others = LOAN_TYPES.slice(1).some((t) => interest[t] > 0);
  const parts: Part[] = withPrincipal.map((t) => ({ kind: 'LOAN', ...onlyLoan(t, row, loans), paise: principal[t] + (others ? interest[t] : 0) }));
  const placed = parts.reduce((s, p) => s + p.paise, 0);
  if (total > placed) {
    if (parts.length === 1 && !others) parts[0].paise = total;
    else parts.push({ kind: 'LOAN_INTEREST', loanType: null, caseNo: null, paise: total - placed });
  }
  return parts;
}

function toParts(row: DemandRow, repayments: DemandRepayment[], loans: MemberLoan[]): SalaryPart[] {
  const own = (kind: SalaryPartKind, v: unknown): Part => ({ kind, loanType: null, caseNo: null, paise: toPaise(v) });
  const parts = [...loanParts(row, repayments, loans), own('DEPOSIT', row.deposit), own('FRS1', row.frs1), own('FRS2', row.frs2), own('SHARES', row.shares)].filter((p) => p.paise > 0);
  const asked = toPaise(row.total);
  const rest = asked - parts.reduce((s, p) => s + p.paise, 0);
  // Parts that say more than was asked cannot all be right: then only the total is shown.
  if (rest < 0) return [{ kind: 'OTHER', loanType: null, caseNo: null, amount: fromPaise(asked) }];
  if (rest > 0) parts.push({ kind: 'OTHER', loanType: null, caseNo: null, paise: rest });
  return parts.map(({ paise, ...p }) => ({ ...p, amount: fromPaise(paise) }));
}

/**
 * The newest twelve months, oldest first. `current` = monthIndex of the running month: a deduction that is still not posted two
 * months later, or that was overtaken by a later posted month, is no longer "on its way".
 */
export function toSalaryMonths(src: { current: number; rows: DemandRow[]; repayments: DemandRepayment[]; loans: MemberLoan[] }): SalaryMonth[] {
  const at = (r: { year: number; month: number }) => monthIndex(r.year, r.month);
  const rows = src.rows.filter((r) => toPaise(r.total) > 0).sort((a, b) => at(a) - at(b)).slice(-SALARY_MONTHS);
  const lastPosted = Math.max(-1, ...rows.filter((r) => r.posted).map(at));
  return rows.map((r) => {
    const asked = toPaise(r.total);
    const base = { month: firstOf(at(r)), asked: fromPaise(asked), parts: toParts(r, src.repayments.filter((p) => at(p) === at(r)), src.loans) };
    if (!r.posted) {
      const over = at(r) < lastPosted || at(r) < src.current - 2;
      return { ...base, received: null, receivedOn: null, status: over ? 'NOT_RECORDED' : 'WAITING', missing: null };
    }
    const balance = Math.max(0, toPaise(r.balance));
    const postedOn = dateOnly(r.posted_on);
    const received = r.at_counter ? 0 : Math.min(asked, Math.max(0, asked - balance - toPaise(r.written_off)));
    const short = asked - received;
    return {
      ...base,
      received: fromPaise(received),
      receivedOn: received > 0 ? postedOn : null,
      status: short > 0 ? 'SHORT' : 'RECEIVED',
      // The day of a later payment is stored only for a Demand Receipt at the counter that settled the whole month.
      missing: short > 0 ? { amount: fromPaise(short), cameOn: r.at_counter && balance === 0 ? postedOn : null } : null,
    };
  });
}
