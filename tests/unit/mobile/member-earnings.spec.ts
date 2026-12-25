import { NotFoundException } from '@nestjs/common';
import { MemberEarningsService } from '../../../src/modules/mobile/data/member-earnings.service';
import { toEarnings } from '../../../src/modules/mobile/data/member-earnings.mapper';

const ME = { mbno: '900000001', deviceId: 7 };
/** lines of one voucher: code -> debit minus credit */
const voucher = (day: string, no: string, heads: Record<string, number>, narration = '') => Object.entries(heads).map(([code, net]) => ({ day, voucher: no, code, net: String(net), narration }));
const run = (lines: any[], dividends: any[] = [], closed: any[] = []) => toEarnings({ lines, dividends, closed });

describe('toEarnings', () => {
  it('year end entries: the year is the one that is ending, and no rate or base is invented', () => {
    const r = run([...voucher('2026-03-30', 'V1', { E1026: 700, L1004: -700 }), ...voucher('2026-03-30', 'V2', { L1024: 120.5, L1004: -120.5 })]);
    expect(r).toEqual({
      interest: [{ year: 2025, yearBasis: 'CREDITED', amount: '700.00', ratePercent: null, base: null, date: '2026-03-30', into: 'DEPOSIT' }],
      dividend: [{ year: 2025, yearBasis: 'CREDITED', amount: '120.50', ratePercent: null, base: null, date: '2026-03-30', into: 'DEPOSIT' }],
    });
  });

  it('an entry in April or later belongs to the year in which it was credited', () => {
    expect(run(voucher('2026-04-01', 'V', { E1026: 5, L1004: -5 })).interest[0]).toMatchObject({ year: 2026, yearBasis: 'CREDITED' });
  });

  it('both kinds in one voucher', () => {
    const r = run(voucher('2026-03-31', 'V', { E1026: 70, L1024: 30, L1004: -100 }));
    expect([r.interest[0].amount, r.dividend[0].amount]).toEqual(['70.00', '30.00']);
  });

  it.each([
    ['a dividend that is only held back', { L1024: 0 }],
    ['no other side', { L1024: 50 }],
    ['only between expense heads', { E1026: 50, E1023: -50 }],
    ['both kinds, but less reached the member', { E1026: 70, L1024: 30, L1004: -80 }],
  ])('is not money received: %s', (_n, heads) => {
    expect(run(voucher('2026-03-31', 'V', heads as any))).toEqual({ dividend: [], interest: [] });
  });

  it('account closed: the dividend is part of a bigger bank payment', () => {
    expect(run(voucher('2025-10-17', 'V', { A1008: -1150, L1004: 1000, L1002: 100, L1024: 50 })).dividend).toMatchObject([{ amount: '50.00', into: 'PAID_OUT' }]);
  });

  it('taken back later: lowers the newest amount before it; fully taken back = no entry', () => {
    const credit = voucher('2025-03-31', 'A', { E1026: 100, L1004: -100 });
    expect(run([...credit, ...voucher('2025-06-01', 'B', { E1026: -40, L1004: 40 })]).interest).toMatchObject([{ year: 2024, amount: '60.00', date: '2025-03-31' }]);
    expect(run([...credit, ...voucher('2025-06-01', 'B', { E1026: -100, L1004: 100 })]).interest).toEqual([]);
    expect(run([...voucher('2025-01-01', 'B', { E1026: -40, L1004: 40 }), ...credit]).interest).toMatchObject([{ amount: '100.00' }]);
  });

  it('two credits in one year are added; the day is the last one', () => {
    const r = run([...voucher('2025-06-01', 'A', { L1024: 10.1, L1004: -10.1 }), ...voucher('2026-03-31', 'B', { L1024: 20.2, A1008: -20.2 })]);
    expect(r.dividend).toMatchObject([{ year: 2025, amount: '30.30', date: '2026-03-31', into: null }]);
  });

  it('a dividend paid by the desktop has the stored year, rate and average share value', () => {
    const d = { year: 2026, share_amount: '29930.00', dividend_rate: '10.00', dividend_amount: '249.42', voucher_no: 'R1' };
    const paid = run(voucher('2027-08-09', 'R1', { L1024: 249.42, A1001: -249.42 }), [d]);
    expect(paid.dividend).toEqual([{ year: 2026, yearBasis: 'EARNED', amount: '249.42', ratePercent: '10', base: '2494.17', date: '2027-08-09', into: 'PAID_OUT' }]);
    const credited = run(voucher('2027-08-09', 'V9', { L1024: 250, L1001: -250 }, 'Dividend Credit - FY 2026'), [{ ...d, voucher_no: null }]);
    expect(credited.dividend).toMatchObject([{ year: 2026, amount: '250.00', ratePercent: '10', into: 'SHARES' }]);
    // the same voucher number on something else is not this dividend
    expect(run(voucher('2020-08-09', 'R1', { L1024: 5, A1001: -5 }), [d]).dividend).toMatchObject([{ year: 2020, ratePercent: null, base: null }]);
  });

  it('a dividend marked as paid without a ledger entry is not shown', () => {
    expect(run([], [{ year: 2026, share_amount: 1, dividend_rate: 10, dividend_amount: 5, voucher_no: 'R1' }]).dividend).toEqual([]);
  });

  it('interest rate only from a closed year with the same amount; never a base', () => {
    const lines = voucher('2027-03-31', 'V', { E1026: 70, L1004: -70 });
    expect(run(lines, [], [{ year: 2026, rate: '7.000', amount: '70.0000' }]).interest[0]).toMatchObject({ yearBasis: 'EARNED', ratePercent: '7', base: null });
    expect(run(lines, [], [{ year: 2026, rate: '7.000', amount: '71' }]).interest[0]).toMatchObject({ yearBasis: 'CREDITED', ratePercent: null });
    expect(run([], [], [{ year: 2026, rate: '7.000', amount: 'NaN' }]).interest).toEqual([]);
  });

  it('the newest five years, oldest first', () => {
    const lines = [2020, 2021, 2022, 2023, 2024, 2025].flatMap((y) => voucher(`${y}-03-31`, 'V', { E1026: y, L1004: -y }));
    expect(run(lines).interest.map((x) => x.year)).toEqual([2020, 2021, 2022, 2023, 2024]);
  });
});

describe('MemberEarningsService', () => {
  function build(on = true, rows: any[] = []) {
    const ds = { query: jest.fn(async (sql: string, _p?: any[]) => (sql.includes('getworkingdate') ? [{ d: '2026-08-26' }] : sql.includes('FROM ledger') ? rows : [])) };
    const flags = { assertOn: jest.fn(async (_k: string) => { if (!on) throw new NotFoundException('off'); }) };
    return { ds, flags, svc: new MemberEarningsService(ds as any, flags as any) };
  }

  it('every query is for the member in the token, from five years before this one', async () => {
    const { svc, ds, flags } = build(true, voucher('2026-03-31', 'SECRET-V', { E1026: 1, L1004: -1 }, 'SECRET NOTE'));
    const r = await svc.earnings(ME);
    expect(flags.assertOn).toHaveBeenCalledWith('earnings');
    const own = ds.query.mock.calls.filter((c) => !c[0].includes('getworkingdate'));
    expect(own).toHaveLength(3);
    for (const [sql, p] of own) {
      expect(sql).toContain('mbno = $1');
      expect(p![0]).toBe('900000001');
    }
    expect(own.find((c) => c[0].includes('FROM ledger'))![1]![1]).toBe('2021-04-01');
    expect(r.asOf).toBe('2026-08-26');
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  it('no entries: two empty lists', async () => {
    await expect(build().svc.earnings(ME)).resolves.toEqual({ asOf: '2026-08-26', dividend: [], interest: [] });
  });

  it('switched off: nothing is read', async () => {
    const { svc, ds } = build(false);
    await expect(svc.earnings(ME)).rejects.toBeInstanceOf(NotFoundException);
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('a database error is an error, never "nothing earned"', async () => {
    const t = build();
    t.ds.query.mockRejectedValue(new Error('db down'));
    await expect(t.svc.earnings(ME)).rejects.toThrow('db down');
  });

  it('start-up adds both switches as OFF and never changes an existing one; a failure does not stop the server', async () => {
    const t = build();
    await t.svc.onModuleInit();
    const sql = t.ds.query.mock.calls[0][0];
    expect(sql).toMatch(/'earnings', false/);
    expect(sql).toMatch(/'salary', false/);
    expect(sql).toContain('ON CONFLICT (key) DO NOTHING');
    t.ds.query.mockRejectedValueOnce(new Error('no table'));
    jest.spyOn((t.svc as any).logger, 'error').mockImplementation(() => undefined);
    await expect(t.svc.onModuleInit()).resolves.toBeUndefined();
  });
});
