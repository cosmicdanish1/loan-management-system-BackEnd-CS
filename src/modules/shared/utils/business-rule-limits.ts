/**
 * ES-356: the limits every numeric business rule must respect, whichever screen or API saves it. A negative loan rate or a rate
 * of 1000 % was accepted by one of the two save paths and then used for every new loan.
 *
 * The limit follows from the name of the rule: a rate or a percentage is 0 to 100, a day of the month is 1 to 31, every other
 * number is zero or more. Returns what is wrong, or null when the value is fine.
 */
export function numericRuleProblem(key: string, value: unknown): string | null {
  const text = String(value ?? '').trim();
  const n = text === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) return 'must be a number';
  const [min, max] = /_(RATE|PCT)$/.test(key) ? [0, 100] : /_DAY$/.test(key) ? [1, 31] : [0, Infinity];
  if (n < min) return min === 0 ? 'must be zero or more' : `must be at least ${min}`;
  if (n > max) return `must be at most ${max}`;
  return null;
}

/** "RULE_X: 12 -> 13, ..." for the audit log: only what really changed ("12" and 12.00 are the same value). */
export function describeRuleChanges(before: Record<string, any>, after: Record<string, any>): string[] {
  const text = (v: any) => (v === undefined || v === null || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const same = (a: string, b: string) => a === b || (a.trim() !== '' && b.trim() !== '' && Number(a) === Number(b));
  return Object.keys(after)
    .filter((k) => !same(text(before?.[k]), text(after[k])))
    .map((k) => `${k}: ${text(before?.[k])} -> ${text(after[k])}`);
}
