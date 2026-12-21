import { KovaToolOutput } from './kova-tool.types';

/**
 * Which way an answer is shown is decided here, in code, never by the model. The model only writes words.
 *  - value:  one row with a few columns -> a sentence, no table
 *  - table:  everything else; a lead sentence first, then cards and a chart when the tool made them
 */
export type KovaShape = 'value' | 'table';

export interface KovaCard { label: string; value: string; tone?: 'good' | 'bad' | 'neutral'; note?: string }
export interface KovaChart { kind: 'bar' | 'line'; title: string; points: Array<{ label: string; value: number; group?: string }> }

export const inr = (n: unknown): string => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '');

/** Columns whose total means something. Balances, closing and opening figures are never summed. */
const SUMMABLE = /^(amount|debit|credit|demand|totaldemand|emi|principal|interest|loanamount|loan_amount|sanctionedamount|disbursedamount|amt)$/i;
const DATE_KEY = /^(date|transdate|trans_date|txndate|entrydate)$/i;
const BALANCE_KEY = /^(balance|closing|closingbalance)$/i;
const DEFAULT_SUMMARY = /^\d+\s+row\(s\)$/;

/** The lead sentence above a table: the tool's own, else the row count and the total of each summable column. */
export function leadSentence(out: KovaToolOutput, shown: number, total: number): string | undefined {
  if (out.summary && !DEFAULT_SUMMARY.test(out.summary.trim())) return out.summary;
  if (!total) return undefined;
  const parts: string[] = [`${total.toLocaleString('en-IN')} row(s)`];
  for (const c of out.columns) {
    if (!SUMMABLE.test(c.key)) continue;
    const vals = out.rows.map((r) => r[c.key]).filter((v) => v !== '' && v !== null && v !== undefined);
    if (!vals.length || !vals.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    const sum = Math.round((vals as number[]).reduce((acc, v) => acc + v, 0) * 100) / 100;
    parts.push(`total ${c.label.toLowerCase()} ${inr(sum)}`);
  }
  const text = parts.join(', ');
  return shown < total ? `${text} (the figures cover the ${shown.toLocaleString('en-IN')} rows shown)` : text;
}

/** A line chart of a running balance over dates, when the table has both and at least 3 points. */
export function autoLineChart(out: KovaToolOutput): KovaChart | undefined {
  const dateCol = out.columns.find((c) => DATE_KEY.test(c.key));
  const balCol = out.columns.find((c) => BALANCE_KEY.test(c.key));
  if (!dateCol || !balCol) return undefined;
  const pts = out.rows
    .map((r) => ({ label: String(r[dateCol.key] ?? ''), value: Number(r[balCol.key]) }))
    .filter((p) => p.label && Number.isFinite(p.value));
  if (pts.length < 3) return undefined;
  const step = Math.ceil(pts.length / 60);
  return { kind: 'line', title: `${balCol.label} over time`, points: pts.filter((_, i) => i % step === 0 || i === pts.length - 1) };
}

export function decideShape(out: KovaToolOutput): { shape: KovaShape; chart?: KovaChart } {
  const chart = out.chart ?? autoLineChart(out);
  const single = !out.cards?.length && !chart && !out.compare && out.rows.length === 1 && out.columns.length >= 1 && out.columns.length <= 4;
  return { shape: single ? 'value' : 'table', ...(chart ? { chart } : {}) };
}
