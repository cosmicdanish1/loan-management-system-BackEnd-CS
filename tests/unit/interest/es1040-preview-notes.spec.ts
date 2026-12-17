import { InterestService } from '../../../src/modules/interest/interest.service';

// ES-1040: the yearly fund preview says when the year is already closed or has not started
describe('ES-1040 yearly fund preview notes', () => {
  const mk = (o: { closed?: number; start?: string; working?: string }) => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM getworkingdate/.test(sql)) return [{ d: o.working ?? '2026-12-17' }];
        if (/FROM rd_financial_year_summary/.test(sql)) return [{ n: o.closed ?? 0 }];
        if (/SELECT to_char\(\(start_date/.test(sql) && /WHERE yearcode/.test(sql)) return [{ s: o.start ?? '2026-04-01' }];
        if (/FROM yearend/.test(sql)) return [{ yearcode: 3, s: '2026-04-01' }];
        if (/FROM member_master/.test(sql)) return [{ m: '5', n: 'Ram' }];
        return [];
      }),
    };
    const rd: any = { previewFinancialYearClosing: jest.fn().mockResolvedValue({ total: 1, members: [{ mbno: '5', totalInterestIfClosedNow: 700, currentBalance: 10000 }] }) };
    return new InterestService({} as any, {} as any, {} as any, { find: jest.fn() } as any, { find: jest.fn() } as any, { getBusinessRules: jest.fn().mockResolvedValue({}) } as any, ds, rd);
  };
  const dto: any = { fromDate: '2026-04-01', toDate: '2027-03-31' };

  it('a closed year is flagged as a what-if', async () => {
    const r = await mk({ closed: 4436 }).processYearlyFundProcess(dto, true);
    expect(r.voucherNumber).toMatch(/^PREVIEW - NOTE: this financial year is already closed for 4436 members/);
  });

  it('a year that starts after the working date is flagged', async () => {
    const r = await mk({ start: '2027-04-01', working: '2026-12-17' }).processYearlyFundProcess(dto, true);
    expect(r.voucherNumber).toMatch(/starts on 2027-04-01, after the working date 2026-12-17/);
  });

  it('an open, started year has no note', async () => {
    expect((await mk({}).processYearlyFundProcess(dto, true)).voucherNumber).toBe('PREVIEW');
  });
});
