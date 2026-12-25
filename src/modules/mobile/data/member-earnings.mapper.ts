import { money } from './member-view.mappers';

/**
 * Allow-list for GET /mobile/earnings (same rule as member-view.mappers.ts: a field that is not named here cannot reach a phone).
 * What counts is the LEDGER: money that really reached the member. A dividend that is only calculated, or approved but not paid,
 * has no such entry and is never shown. Left out on purpose: voucher numbers, narrations and staff names.
 */

export const INTEREST_HEAD = 'E1026'; // interest on the compulsory deposit
export const DIVIDEND_HEAD = 'L1024'; // dividend payable
const DEPOSIT_HEAD = 'L1004';
const SHARE_HEAD = 'L1001';
/** cash in hand and the society's current accounts */
const MONEY_HEADS = new Set(['A1001', 'A1007', 'A1008', 'A1009', 'A1010', 'A1011', 'A1012', 'A1013', 'A1015', 'A1017', 'A1051', 'A1053']);

export const EARNING_YEARS = 5;

/** One head of one voucher of the member. `net` = debit minus credit. */
export interface EarningLine {
  day: string; // YYYY-MM-DD
  voucher: string;
  code: string;
  net: unknown;
  narration?: string | null;
}

/** A dividend the office has paid or credited (dividend_master): the only place that stores its year, rate and base. */
export interface SettledDividend {
  year: number;
  /** the SUM of the twelve month-end share balances, as the desktop stores it */
  share_amount: unknown;
  dividend_rate: unknown;
  dividend_amount: unknown;
  voucher_no?: string | null;
}

/** A closed RD/CD year (rd_financial_year_summary): the only place that stores the interest rate. */
export interface ClosedDepositYear {
  year: number;
  rate: unknown;
  amount: unknown;
}

export type EarnedInto = 'DEPOSIT' | 'SHARES' | 'PAID_OUT';
export type YearBasis = 'CREDITED' | 'EARNED';

export interface EarnedYear {
  /** the calendar year in which the financial year starts: 2025 = 2025-26 */
  year: number;
  /** EARNED = the year the office stored for it; CREDITED = the year in which it was credited (nothing else is stored) */
  yearBasis: YearBasis;
  amount: string;
  ratePercent: string | null;
  base: string | null;
  date: string;
  into: EarnedInto | null;
}

interface Entry {
  year: number;
  basis: YearBasis;
  paise: number;
  day: string;
  into: Set<EarnedInto | null>;
  rate: string | null;
  basePaise: number | null;
}

const toPaise = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const fromPaise = (p: number): string => money(p / 100);
const percent = (v: unknown): string | null => {
  const n = v === null || v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? String(n) : null;
};

/** Start year of the financial year (April to March) of a YYYY-MM-DD day. */
export const fyStartOf = (day: string): number => Number(day.slice(0, 4)) - (Number(day.slice(5, 7)) >= 4 ? 0 : 1);

function intoOf(credits: Map<string, number>): EarnedInto | null {
  const top = [...credits].filter(([, p]) => p > 0).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (top === DEPOSIT_HEAD) return 'DEPOSIT';
  if (top === SHARE_HEAD) return 'SHARES';
  return top && MONEY_HEADS.has(top) ? 'PAID_OUT' : null;
}

interface Voucher {
  day: string;
  voucher: string;
  narration: string;
  interest: number;
  dividend: number;
  into: EarnedInto | null;
}

/**
 * What a voucher really brought (or took back, negative), per kind. The other side of the entry must be the member's own account or
 * money paid out: an entry that only moves between expense heads, or only holds a dividend back, brought nothing.
 */
function toVoucher(lines: EarningLine[]): Voucher {
  let interest = 0;
  let dividend = 0;
  const others = new Map<string, number>(); // credit minus debit
  for (const l of lines) {
    const p = toPaise(l.net);
    if (l.code === INTEREST_HEAD) interest += p;
    else if (l.code === DIVIDEND_HEAD) dividend += p;
    else if (!l.code.startsWith('E')) others.set(l.code, (others.get(l.code) ?? 0) - p);
  }
  const reached = [...others.values()].reduce((a, b) => a + b, 0);
  const total = interest + dividend;
  if (reached !== total) {
    if (interest !== 0 && dividend !== 0) {
      // Both kinds in one entry and less reached the member: which one was short is not known, so neither is claimed.
      if (!(interest > 0 && dividend > 0 && reached > total)) interest = dividend = 0;
    } else {
      const part = total > 0 ? Math.max(0, Math.min(total, reached)) : Math.min(0, Math.max(total, reached));
      if (interest !== 0) interest = part;
      else dividend = part;
    }
  }
  return { day: lines[0].day, voucher: lines[0].voucher, narration: String(lines.find((l) => l.code === DIVIDEND_HEAD)?.narration ?? ''), interest, dividend, into: intoOf(others) };
}

function add(list: Entry[], v: Voucher, paise: number, stored?: { year: number; rate: string | null; basePaise: number | null }) {
  if (paise < 0) {
    // Taken back later (a correction): it lowers the newest amounts before it, never below nothing.
    let left = -paise;
    for (const e of [...list].sort((a, b) => b.day.localeCompare(a.day))) {
      const cut = Math.min(left, e.paise);
      if (cut === 0) continue;
      e.paise -= cut;
      left -= cut;
      e.rate = null; // the stored rate and base do not give the lower amount any more
      e.basePaise = null;
    }
    return;
  }
  if (paise === 0) return;
  const year = stored?.year ?? fyStartOf(v.day);
  const basis: YearBasis = stored ? 'EARNED' : 'CREDITED';
  const same = list.find((e) => e.year === year && e.basis === basis);
  if (!same) {
    list.push({ year, basis, paise, day: v.day, into: new Set([v.into]), rate: stored?.rate ?? null, basePaise: stored?.basePaise ?? null });
    return;
  }
  same.paise += paise;
  same.day = v.day; // vouchers come in day order
  same.into.add(v.into);
}

const finish = (list: Entry[]): EarnedYear[] =>
  list
    .filter((e) => e.paise > 0)
    .sort((a, b) => a.year - b.year || a.day.localeCompare(b.day))
    .slice(-EARNING_YEARS)
    .map((e) => ({
      year: e.year,
      yearBasis: e.basis,
      amount: fromPaise(e.paise),
      ratePercent: e.rate,
      base: e.basePaise === null ? null : fromPaise(e.basePaise),
      date: e.day,
      into: e.into.size === 1 ? [...e.into][0] : null,
    }));

export function toEarnings(src: { lines: EarningLine[]; dividends: SettledDividend[]; closed: ClosedDepositYear[] }): { dividend: EarnedYear[]; interest: EarnedYear[] } {
  const groups = new Map<string, EarningLine[]>();
  for (const l of src.lines) {
    const key = `${l.day}|${l.voucher}`;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  const vouchers = [...groups.values()].map(toVoucher).sort((a, b) => a.day.localeCompare(b.day));

  const dividend: Entry[] = [];
  const interest: Entry[] = [];
  const open = [...src.dividends];
  for (const v of vouchers) {
    add(interest, v, v.interest);
    // The desktop writes the ledger amount rounded to whole rupees in some versions, so less than one rupee apart is the same dividend.
    const at = open.findIndex(
      (d) =>
        v.dividend > 0 &&
        Math.abs(toPaise(d.dividend_amount) - v.dividend) < 100 &&
        ((!!d.voucher_no && d.voucher_no === v.voucher) || v.narration.trim() === `Dividend Credit - FY ${d.year}`),
    );
    const d = at < 0 ? null : open.splice(at, 1)[0];
    const base = d ? Math.round(toPaise(d.share_amount) / 12) : 0;
    add(dividend, v, v.dividend, d ? { year: Number(d.year), rate: percent(d.dividend_rate), basePaise: base > 0 ? base : null } : undefined);
  }
  for (const e of interest) {
    const c = src.closed.find((x) => Number(x.year) === e.year && toPaise(x.amount) === e.paise);
    if (c) {
      e.rate = percent(c.rate);
      e.basis = 'EARNED';
    }
  }
  return { dividend: finish(dividend), interest: finish(interest) };
}
