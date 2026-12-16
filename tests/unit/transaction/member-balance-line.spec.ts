import { BadRequestException } from '@nestjs/common';
import { applyMemberBalanceLine, requiredCover } from '../../../src/modules/transaction/services-v2/member-balance-line';

// ES-835 / 836 / 837 / 838: the one routine that moves a member's stored balance at Pass
const mk = (o: { row?: any | null; rules?: Record<string, string> } = {}) => {
  let row: any | null = o.row === undefined ? { bal: 0, rln: 0 } : o.row;
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const q = jest.fn(async (sql: string, params?: any[]) => {
    calls.push({ sql, params });
    if (/FROM member_balances WHERE mbno/.test(sql)) return row ? [row] : [];
    if (/INSERT INTO member_balances/.test(sql)) { row = { bal: 0, rln: 0 }; return []; }
    if (/FROM system_configs/.test(sql)) {
      const key = /key = '([A-Z_]+)'/.exec(sql)?.[1] ?? String(params?.[0]);
      return o.rules && o.rules[key] !== undefined ? [{ value: o.rules[key] }] : [];
    }
    return [];
  });
  return { runner: { query: q }, calls, get row() { return row; } };
};
const CD = { col: 'compulsory_deposit', type: 'LIABILITY' as const };
const SH = { col: 'shares', type: 'LIABILITY' as const };
const FRS = { col: 'frsbalance', type: 'LIABILITY' as const };
const RLN = { col: 'regularloan', type: 'ASSET' as const };
const line = (t: ReturnType<typeof mk>, over: any = {}) => applyMemberBalanceLine(t.runner, { mbno: '7', voucherNo: 'V1', headCode: 'L1004', balCol: CD, side: 'CR', amount: 100, enforceCover: true, ...over });
const updated = (t: ReturnType<typeof mk>) => t.calls.filter((c) => /UPDATE member_balances/.test(c.sql)).map((c) => c.params);

describe('applyMemberBalanceLine', () => {
  it('ES-836: a member with no balance row gets one, and the first deposit is stored', async () => {
    const t = mk({ row: null });
    const r = await line(t, { amount: 1000 });
    expect(t.calls.some((c) => /INSERT INTO member_balances/.test(c.sql))).toBe(true);
    expect(r).toEqual({ before: 0, after: 1000 });
    expect(updated(t)).toEqual([[1000, '7']]);
  });
  it('ES-835: MD / MD1 lines move the FRS balance up on a credit', async () => {
    const t = mk({ row: { bal: 200, rln: 0 } });
    expect((await line(t, { headCode: 'L1002', balCol: FRS, side: 'CR', amount: 500 })).after).toBe(700);
  });
  it('ES-837: a payment above the balance is refused, nothing is stored', async () => {
    const t = mk({ row: { bal: 1500, rln: 0 } });
    await expect(line(t, { side: 'DR', amount: 5000 })).rejects.toThrow(/holds only ₹1500.00/);
    expect(updated(t)).toEqual([]);
    const s = mk({ row: { bal: 2000, rln: 0 } });
    await expect(line(s, { headCode: 'L1001', balCol: SH, side: 'DR', amount: 5000 })).rejects.toBeInstanceOf(BadRequestException);
    const f = mk({ row: { bal: 500, rln: 0 } });
    await expect(line(f, { headCode: 'L1002', balCol: FRS, side: 'DR', amount: 7777 })).rejects.toThrow(/FRS/);
  });
  it('ES-837: paying out exactly the balance is allowed when there is no loan', async () => {
    const t = mk({ row: { bal: 1500, rln: 0 } });
    expect((await line(t, { side: 'DR', amount: 1500 })).after).toBe(0);
  });
  it('ES-838: with an open regular loan the share cover stays (5% of the loan)', async () => {
    const t = mk({ row: { bal: 5000, rln: 50000 } });
    await expect(line(t, { headCode: 'L1001', balCol: SH, side: 'DR', amount: 5000 })).rejects.toThrow(/needs ₹2500.00 of share capital as cover.*at most ₹2500.00/);
    expect((await line(mk({ row: { bal: 5000, rln: 50000 } }), { headCode: 'L1001', balCol: SH, side: 'DR', amount: 2500 })).after).toBe(2500);
  });
  it('ES-838: a CD withdrawal keeps the RD / CD cover too, and the rule can be switched off', async () => {
    await expect(line(mk({ row: { bal: 5000, rln: 100000 } }), { side: 'DR', amount: 5000 })).rejects.toThrow(/needs ₹5000.00/);
    const off = mk({ row: { bal: 5000, rln: 100000 }, rules: { RULE_LOAN_ELIGIBILITY_APPLY_RLN: 'false' } });
    expect((await line(off, { side: 'DR', amount: 5000 })).after).toBe(0);
    const ignore = mk({ row: { bal: 5000, rln: 100000 }, rules: { RULE_LOAN_R_SHORTFALL_MODE: 'IGNORE' } });
    expect((await line(ignore, { side: 'DR', amount: 5000 })).after).toBe(0);
  });
  it('a journal (enforceCover false) can settle a loan from CD / share, only never below zero', async () => {
    const t = mk({ row: { bal: 5000, rln: 50000 } });
    expect((await line(t, { side: 'DR', amount: 5000, enforceCover: false })).after).toBe(0);
  });
  it('ES-825: a loan repayment above what is owed is still refused; a loan increase is fine', async () => {
    await expect(line(mk({ row: { bal: 100, rln: 100 } }), { headCode: 'A1002', balCol: RLN, side: 'CR', amount: 500 })).rejects.toThrow(/owes only ₹100.00/);
    expect((await line(mk({ row: { bal: 100, rln: 100 } }), { headCode: 'A1002', balCol: RLN, side: 'DR', amount: 500 })).after).toBe(600);
  });
  it('requiredCover is 0 without a loan and for heads that have no cover rule', async () => {
    expect(await requiredCover(mk().runner, '7', 'shares', 0)).toBe(0);
    expect(await requiredCover(mk().runner, '7', 'frsbalance', 50000)).toBe(0);
  });
});
