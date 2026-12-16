// ES-969: Transfer Entries and P&L Year End run only from the year's last day; the years before must be closed.
import { BadRequestException } from '@nestjs/common';
import { FinancialYearService } from '../../../src/modules/admin/services/financial-year.service';

function mk(opts: { end?: string; working?: string | null; rule?: string | null; open?: number | null; fy?: any } = {}) {
  const fy = opts.fy ?? { yearCode: 2, startDate: new Date('2027-04-01'), endDate: new Date('2028-03-31'), closedAt: null };
  const qb: any = { where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(fy) };
  const repo: any = { findOne: jest.fn().mockResolvedValue(fy), createQueryBuilder: jest.fn(() => qb), update: jest.fn() };
  const calls: any[] = [];
  const route = (sql: string) => {
    if (/FROM getworkingdate WHERE dayend_flag/.test(sql)) return opts.working === null ? [] : [{ d: opts.working ?? '2028-03-31' }];
    if (/SELECT CURRENT_DATE/.test(sql)) return [{ d: '2028-03-31' }];
    if (/RULE_YEAR_END_ALLOW_EARLY/.test(sql)) return opts.rule ? [{ value: opts.rule }] : [];
    if (/yearcode < \$1/.test(sql)) return opts.open ? [{ yearcode: opts.open }] : [];
    if (/AS d FROM yearend WHERE yearcode/.test(sql)) return [{ d: opts.end ?? '2028-03-31' }];
    if (/AS s, /.test(sql)) return [{ s: '2028-04-01', e: '2029-03-31' }];
    if (/closingbalance FROM \(/.test(sql)) return [{ head_code: 'A1', parent_code: null, closingbalance: '500' }];
    if (/SELECT head_code, closing_bal FROM yearend_head/.test(sql)) return [{ head_code: 'A1', closing_bal: '500' }];
    if (/COUNT/.test(sql)) return [{ cnt: '1' }];
    if (/COALESCE\(SUM/.test(sql)) return [{ total_income: '100', total_expense: '40' }];
    if (/SELECT code FROM headmaster WHERE code/.test(sql)) return [{ code: 'L1006' }];
    return [];
  };
  const run = jest.fn(async (sql: string, params?: any[]) => { calls.push([sql, params]); return route(sql); });
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: run };
  const ds: any = { query: run, createQueryRunner: jest.fn(() => qr) };
  return { svc: new FinancialYearService(repo, ds), qr, calls, repo };
}
const wrote = (calls: any[], re: RegExp) => calls.some((c) => re.test(c[0]));

describe('ES-969 Transfer Entries', () => {
  it('refuses a year whose last day has not come (running year, or a future year picked in the list)', async () => {
    const t = mk({ end: '2028-03-31', working: '2027-12-09' });
    const e: any = await t.svc.initiateTransfer(2, 'u').catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toMatchObject({ code: 'YEAR_NOT_ENDED' });
    expect(String(e.message)).toMatch(/has not ended: its last day is 2028-03-31 and the open working date is 2027-12-09/);
    expect(wrote(t.calls, /INSERT INTO yearend_head|DELETE FROM yearend_head/)).toBe(false); // nothing archived or cleared
    expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('is allowed on the last day itself', async () => {
    const t = mk({ end: '2028-03-31', working: '2028-03-31' });
    await t.svc.initiateTransfer(2, 'u');
    expect(wrote(t.calls, /INSERT INTO yearend_head/)).toBe(true);
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('is allowed after the last day', async () => {
    const t = mk({ end: '2028-03-31', working: '2028-04-02' });
    await t.svc.initiateTransfer(2, 'u');
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('with no open working date the server date is used', async () => {
    const t = mk({ end: '2028-03-31', working: null });  // CURRENT_DATE answers 2028-03-31
    await t.svc.initiateTransfer(2, 'u');
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('RULE_YEAR_END_ALLOW_EARLY = true lifts the date rule (test databases only)', async () => {
    const t = mk({ end: '2028-03-31', working: '2027-12-09', rule: 'true' });
    await t.svc.initiateTransfer(2, 'u');
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('any other value of the rule does not lift it', async () => {
    const t = mk({ end: '2028-03-31', working: '2027-12-09', rule: 'false' });
    await expect(t.svc.initiateTransfer(2, 'u')).rejects.toThrow(/has not ended/);
  });
  it('an earlier open year is still refused first', async () => {
    const t = mk({ working: '2028-04-02', open: 1 });
    await expect(t.svc.initiateTransfer(2, 'u')).rejects.toThrow(/Financial Year 1 is not closed yet/);
  });
});

describe('ES-969 P&L Year End', () => {
  it('refuses before the last day and changes nothing', async () => {
    const t = mk({ end: '2028-03-31', working: '2027-12-09' });
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/has not ended/);
    expect(wrote(t.calls, /SET op_bal|INSERT INTO yearend \(|closed_at = NOW/)).toBe(false);
    expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('refuses while an earlier year is still open', async () => {
    const t = mk({ working: '2028-04-02', open: 1 });
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/Financial Year 1 is not closed yet/);
    expect(wrote(t.calls, /closed_at = NOW/)).toBe(false);
  });
  it('runs on the last day and closes the year', async () => {
    const t = mk({ end: '2028-03-31', working: '2028-03-31' });
    await t.svc.performPLYearEndProcess('u');
    expect(wrote(t.calls, /closed_at = NOW/)).toBe(true);
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('after the last day it works on the year the screen names (the next year does not exist yet, so "today" is in no year)', async () => {
    const t = mk({ end: '2028-03-31', working: '2028-04-03' });
    t.repo.createQueryBuilder.mockReturnValue({ where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(null) });
    await t.svc.performPLYearEndProcess('u', 2);
    expect(wrote(t.calls, /closed_at = NOW/)).toBe(true);
  });
  it('a year that is already closed is still refused', async () => {
    const t = mk({ fy: { yearCode: 2, startDate: new Date('2027-04-01'), endDate: new Date('2028-03-31'), closedAt: new Date('2028-04-01') } });
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/already closed/);
  });
});

describe('ES-969 plain Close', () => {
  it('still refuses and points to P&L Year End (ES-876), so it can no longer block the carry-forward', async () => {
    const t = mk({ end: '2028-03-31', working: '2027-12-09' });
    await expect(t.svc.closeFinancialYear(2, 'u')).rejects.toThrow(/Run P&L Year End instead/);
    expect(wrote(t.calls, /closed_at/)).toBe(false);
  });
});
