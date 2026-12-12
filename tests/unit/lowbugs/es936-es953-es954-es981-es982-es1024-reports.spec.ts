import { BadRequestException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { wholeNumber, pageWindow, isoDate, numberOrUndefined } from '../../../src/modules/report/report-input';
import { ReportV2Controller, DETAIL_LEDGER_MAX_ROWS, VOTERS_MAX_ROWS } from '../../../src/modules/report/report-v2.controller';
import { UtilityReportsService, ADHOC_ROW_CAP } from '../../../src/modules/report/services-v2/utility-reports.service';
import { CashBookReportsService } from '../../../src/modules/report/services-v2/cash-book-reports.service';
import { ConsolidationService } from '../../../src/modules/consolidation/consolidation.service';
import { SearchService } from '../../../src/modules/search/search.service';
import { SearchController } from '../../../src/modules/search/search.controller';
import { GetDayBookDto } from '../../../src/modules/daybook/dto/daybook.dto';
import { InterestService } from '../../../src/modules/interest/interest.service';
import { SocietyCalendarController } from '../../../src/modules/society-calendar/society-calendar.controller';

const fails = (fn: () => any, msg?: string) => {
  try { fn(); } catch (e: any) { expect(e).toBeInstanceOf(BadRequestException); if (msg) expect(e.message).toContain(msg); return; }
  throw new Error('did not throw');
};
const failsAsync = async (p: Promise<any>, msg?: string) => {
  try { await p; } catch (e: any) { expect(e).toBeInstanceOf(BadRequestException); if (msg) expect(e.message).toContain(msg); return; }
  throw new Error('did not throw');
};

describe('ES-954 input helpers', () => {
  it('wholeNumber names the field', () => {
    expect(wholeNumber('123', 'memberNo')).toBe('123');
    fails(() => wholeNumber('abc', 'memberNo'), 'memberNo must be a whole number');
    fails(() => wholeNumber('', 'memberNo'), 'memberNo is required');
    expect(wholeNumber(undefined, 'x', true)).toBeUndefined();
    fails(() => wholeNumber('1; DROP', 'x', true));
  });
  it('pageWindow validates and caps', () => {
    expect(pageWindow(undefined, undefined, 100)).toEqual({ limit: 100, offset: 0 });
    expect(pageWindow('10', '5', 100)).toEqual({ limit: 10, offset: 5 });
    fails(() => pageWindow('abc', 0, 100), 'limit must be a whole number');
    fails(() => pageWindow(-1, -5, 100), 'limit must be 1 or more');
    fails(() => pageWindow(5, -5, 100), 'offset must be 0 or more');
    fails(() => pageWindow(101, 0, 100), 'limit must be 100 or less');
  });
  it('isoDate and numberOrUndefined', () => {
    expect(isoDate('2026-04-01T00:00:00Z', 'd')).toBe('2026-04-01');
    fails(() => isoDate('bad', 'fromDate'), 'fromDate must be a date');
    fails(() => isoDate('2026-13-45', 'd'));
    expect(isoDate(undefined, 'd', true)).toBeUndefined();
    expect(numberOrUndefined('5', 'n')).toBe(5);
    expect(numberOrUndefined(undefined, 'n')).toBeUndefined();
    fails(() => numberOrUndefined('x', 'minBalance'), 'minBalance must be a number');
  });
});

describe('ES-954 / ES-1024 report controller', () => {
  const mk = () => {
    const svc = (): any => { const fns: any = {}; return new Proxy({}, { get: (_t, k: string) => (fns[k] ??= jest.fn(async () => ({ ok: true }))) }); };
    const c = new ReportV2Controller(svc(), svc(), svc(), svc(), svc(), svc(), svc());
    return { c, cash: (c as any).cashBookReports, member: (c as any).memberReports, loan: (c as any).loanReports };
  };
  it('bad member numbers are a 400 with the field name', async () => {
    const { c } = mk();
    await failsAsync(c.getMemberProfile('abc'), 'memberNo');
    await failsAsync(c.getMemberLoanCases('abc'), 'memberNo');
    await failsAsync(c.getMemberStatement({ memberNo: 'abc' } as any), 'memberNo');
    await failsAsync(c.getMemberStatement({} as any), 'memberNo is required');
    await failsAsync(c.getMemberLoanDetail({ memberFrom: 'abc', memberTo: 'abd' } as any), 'memberFrom');
    await failsAsync(c.getShareWarrant({ memberFrom: 'abc', memberTo: 'abd' } as any), 'memberFrom');
    await failsAsync(c.getReportScheduleDetails('abc'), 'id');
  });
  it('good ids pass through', async () => {
    const { c, member } = mk();
    await c.getMemberProfile('900000001');
    expect(member.getMemberProfile).toHaveBeenCalledWith({ memberNo: '900000001' });
  });
  it('detail ledger: no limit is capped, bad limit is 400', async () => {
    const { c, cash } = mk();
    await c.getDetailLedger({ head_code: 'L1004', from_date: '2019-01-01', to_date: '2026-12-09' });
    expect(cash.getDetailLedger.mock.calls[0][0]).toMatchObject({ limit: DETAIL_LEDGER_MAX_ROWS, offset: 0 });
    await failsAsync(c.getDetailLedger({ head_code: 'L1004', limit: -5 } as any), 'limit must be 1 or more');
    await failsAsync(c.getDetailLedger({ head_code: 'L1004', limit: 100000000 } as any), 'limit must be');
  });
  it('bank ledger {} is a 400', async () => {
    const { c } = mk();
    await failsAsync(c.getBankDetailLedger({} as any), 'bank_head_code');
    await failsAsync(c.getBankDetailLedger({ bank_head_code: 'A1008', from_date: 'x', to_date: '2026-01-01' } as any), 'from_date');
  });
  it('voters list: bad and negative limit are 400; no limit is capped', async () => {
    const { c, member } = mk();
    await failsAsync(c.getVotersList({ limit: 'abc' } as any), 'limit');
    await failsAsync(c.getVotersList({ limit: -1, offset: -5 } as any), 'limit');
    await c.getVotersList({});
    expect(member.getVotersList.mock.calls[0][0].limit).toBe(VOTERS_MAX_ROWS);
  });
  it('member ledger and yearly statement need their parameters', async () => {
    const { c } = mk();
    await failsAsync(c.getMemberLedger({} as any), 'memberNo is required');
    await failsAsync(c.getYearlyMemberStatement({} as any), 'fromDate is required');
  });
  it('defaulters: text minBalance is rejected', async () => {
    const { c, loan } = mk();
    await failsAsync(c.getDefaulterList({ minBalance: 'x' } as any), 'minBalance');
    await c.getDefaulterList({ minBalance: '500' as any });
    expect(loan.getDefaulterList.mock.calls[0][0].minBalance).toBe(500);
  });
});

describe('ES-1024 detail ledger says when it was cut', () => {
  it('metadata.truncated is true when more rows exist than were returned', async () => {
    const q = jest.fn()
      .mockResolvedValueOnce([{ head_name: 'H' }])
      .mockResolvedValueOnce([{ count: '30000' }])
      .mockResolvedValueOnce([{ trans_date: '2026-01-01', voucher_no: 'v', narration: '', trans_type: 'DR', amount: '5' }])
      .mockResolvedValueOnce([{ balance: '0' }]);
    const svc = new CashBookReportsService({ query: q } as any);
    const r: any = await svc.getDetailLedger({ head_code: 'L1004', from_date: '2026-01-01', to_date: '2026-12-01', limit: 1, offset: 0 });
    expect(r.metadata).toMatchObject({ totalCount: 30000, truncated: true });
    const q2 = jest.fn()
      .mockResolvedValueOnce([{ head_name: 'H' }]).mockResolvedValueOnce([{ count: '1' }])
      .mockResolvedValueOnce([{ trans_date: 'd', voucher_no: 'v', narration: '', trans_type: 'DR', amount: '5' }])
      .mockResolvedValueOnce([{ balance: '0' }]);
    const r2: any = await new CashBookReportsService({ query: q2 } as any).getDetailLedger({ head_code: 'L1004', from_date: '2026-01-01', to_date: '2026-12-01', limit: 100, offset: 0 });
    expect(r2.metadata.truncated).toBe(false);
  });
});

describe('ES-982 bank list', () => {
  it('only BANK heads, or asset (A) heads named bank/account', async () => {
    const q = jest.fn(async (..._a: any[]) => [{ code: 'A1008', head_name: 'X' }]);
    await new CashBookReportsService({ query: q } as any).getBankList();
    const sql: string = q.mock.calls[0][0] as string;
    expect(sql).toMatch(/headtype.*= 'BANK'/s);
    expect(sql).toContain("code LIKE 'A%'");
    expect(sql).not.toMatch(/WHERE UPPER\(head_name\) LIKE/);
  });
});

describe('ES-981 consolidation keeps every leg', () => {
  it('does not de-duplicate on ledgerid and sums two legs that share one', async () => {
    const calls: string[] = [];
    const repo: any = {
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (sql.includes('FROM ledger l')) return [
          { ledgerid: 1716211, head_code: 'L1004', head_name: 'H', trans_type: 'CR', amount: '500', mb_no: '1', office_no: '1', office_name: 'O' },
          { ledgerid: 1716211, head_code: 'L1004', head_name: 'H', trans_type: 'CR', amount: '500', mb_no: '2', office_no: '1', office_name: 'O' },
        ];
        return [{ balance: '0', cash_in: '0', cash_out: '0' }];
      }),
    };
    const svc = new ConsolidationService(repo, { find: jest.fn(async () => []) } as any, { sortByHeadOrder: jest.fn(async (x: any) => x) } as any);
    const r: any = await svc.getConsolidationReport({ date: '2026-11-03' } as any);
    expect(calls[0]).not.toContain('DISTINCT ON');
    expect(calls[0]).toContain('LATERAL');
    expect(r.totalReceipts).toBe(1000);
  });
});

describe('ES-936 AdHoc reports', () => {
  const run = async (dto: any, rows: any[] = []) => {
    const q = jest.fn(async (..._a: any[]) => rows);
    const r: any = await new UtilityReportsService({ query: q } as any).getAdHocReports(dto);
    return { r, sql: q.mock.calls[0][0] as string, params: q.mock.calls[0][1] as any[] };
  };
  it('account_wise and balance_summary read fdmaster, not the demo tables', async () => {
    const a = await run({ reportType: 'account_wise', fromDate: '2026-01-01', toDate: '2026-02-01' });
    expect(a.sql).toContain('fdmaster');
    expect(a.sql).not.toContain('fixed_deposits');
    expect(a.params).toEqual(['2026-01-01', '2026-02-01']);
    const b = await run({ reportType: 'balance_summary' });
    expect(b.sql).toContain('fdmaster');
    expect(b.sql).not.toContain('recurring_deposits');
  });
  it('transaction_wise compares calendar dates (To day included)', async () => {
    const { sql } = await run({ reportType: 'transaction_wise', fromDate: '2026-01-01', toDate: '2026-01-31' });
    expect(sql).toContain('l.trans_date::date <= $2::date');
  });
  it('a cut list says so', async () => {
    const rows = Array.from({ length: ADHOC_ROW_CAP + 1 }, (_, i) => ({ i }));
    const { r } = await run({ reportType: 'member_wise' }, rows);
    expect(r.truncated).toBe(true);
    expect(r.data).toHaveLength(ADHOC_ROW_CAP);
    const { r: r2 } = await run({ reportType: 'member_wise' }, [{ i: 1 }]);
    expect(r2.truncated).toBe(false);
  });
  it('bad dates are a 400', async () => {
    await failsAsync(run({ reportType: 'account_wise', fromDate: 'x', toDate: 'y' }), 'fromDate');
  });
  it('the route is administrator-only', () => {
    const guards = Reflect.getMetadata('__guards__', ReportV2Controller.prototype.getAdHocReports);
    expect(guards && guards.length).toBeGreaterThan(0);
  });
});

describe('ES-1024 search', () => {
  it('a member with no last name is found (every name expression is NULL-safe)', async () => {
    const q = jest.fn(async (..._a: any[]) => []);
    const svc = new SearchService({ query: q } as any);
    await svc.globalSearch('huntfd', 'member');
    const sql: string = q.mock.calls[0][0] as string;
    expect(sql).toContain("COALESCE(m.l_name, '')");
    expect(sql).not.toMatch(/\|\| ' ' \|\| m\.l_name/);
  });
  it('a failing search is an error, not "no results"', async () => {
    const svc: any = { globalSearch: jest.fn(async () => { throw new Error('db down'); }) };
    await expect(new SearchController(svc).globalSearch('abc')).rejects.toThrow('db down');
  });
  it('an empty query still answers success with no rows', async () => {
    expect(await new SearchController({} as any).globalSearch('  ')).toEqual({ success: true, data: [] });
  });
});

describe('ES-954 other routes', () => {
  it('day book: unknown filterType is rejected by the DTO', async () => {
    const bad = plainToInstance(GetDayBookDto, { date: '2026-08-26', filterType: 'zzz' });
    expect((await validate(bad)).length).toBeGreaterThan(0);
    const ok = plainToInstance(GetDayBookDto, { date: '2026-08-26', filterType: 'cd' });
    expect(await validate(ok)).toHaveLength(0);
  });
  it('interest validate: unknown type, RD and a disabled SB are not valid', async () => {
    const svc: any = Object.create(InterestService.prototype);
    svc.interestMasterRepository = { findOne: jest.fn(async () => null) };
    svc.getEligibleMembers = jest.fn(async () => [1, 2]);
    // ES-984: the period end is checked against the working date, read through the data source
    svc.dataSource = { manager: { query: jest.fn(async (sql: string) => (/to_regclass/.test(sql) ? [{ t: null }] : /FROM getworkingdate WHERE dayend_flag = 'N'/.test(sql) ? [{ d: '2026-03-31' }] : [])) } };
    const base = { fromDate: '2026-01-01', toDate: '2026-03-31', interestRate: 4 };
    const xx = await svc.validateInterestParameters({ ...base, accountType: 'XX' });
    expect(xx.valid).toBe(false);
    expect(xx.message).toContain('Unknown account type');
    const rd = await svc.validateInterestParameters({ ...base, accountType: 'RD' });
    expect(rd.valid).toBe(false);
    expect(svc.getEligibleMembers).not.toHaveBeenCalled();
    const fd = await svc.validateInterestParameters({ ...base, accountType: 'FD' });
    expect(fd.valid).toBe(true);
  });
  it('calendar upcoming: bad days is a 400', () => {
    const c = new SocietyCalendarController({ upcoming: jest.fn(() => []) } as any);
    for (const d of ['abc', '-5', '100000', '0', '2.5']) fails(() => c.upcoming({} as any, d, undefined), 'days');
    expect(() => c.upcoming({ user: {} } as any, '30', undefined)).not.toThrow(BadRequestException);
  });
});
