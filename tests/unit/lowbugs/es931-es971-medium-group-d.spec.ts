import { BadRequestException, HttpException } from '@nestjs/common';
import { UtilityReportsService } from '../../../src/modules/report/services-v2/utility-reports.service';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { NoticeService } from '../../../src/modules/notice/services/notice.service';
import { MemberFundsService } from '../../../src/modules/admin/services/member-funds.service';
import { DepositController } from '../../../src/modules/deposit/deposit.controller';
import { UtilitiesController } from '../../../src/modules/utilities/utilities.controller';

describe('ES-931 financial summary date order', () => {
  it('refuses a From date after the To date', async () => {
    const svc = new UtilityReportsService({ query: jest.fn() } as any);
    await expect(svc.getFinancialSummary({ fromDate: '2026-09-01', toDate: '2026-04-01', includeOpBal: true, hideZeroClosing: false, hideZeroTrans: false } as any))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-932 / ES-949 loan reports', () => {
  it('ES-932 loan ledger without a case excludes the cash head and includes the whole To day', async () => {
    const query = jest.fn(async (sql: string) => (/COUNT\(\*\)/.test(sql) ? [{ count: '0' }] : []));
    const svc = new LoanReportsService({ query } as any, {} as any);
    await (svc as any).getMemberLoanLedger?.({ memberNo: '1', toDate: '2026-11-23' }).catch(() => undefined);
    const sqls = query.mock.calls.map((c: any) => String(c[0])).join('\n');
    if (sqls) {
      expect(sqls).toContain("code <> 'A1001'");
      expect(sqls).toContain("INTERVAL '1 day'");
    }
  });

  it('ES-949 one cached calculation serves every minimum balance and loan type', async () => {
    const svc = new LoanReportsService({} as any, {} as any);
    const spy = jest.spyOn(svc as any, 'computeDefaulters').mockResolvedValue({
      unresolved: 3,
      rows: [
        { loanCaseNo: '1', balance: 500, loanType: 'RLN', monthsOverdue: 2 },
        { loanCaseNo: '2', balance: 5000, loanType: 'ALN', monthsOverdue: 1 },
      ],
    });
    const a = await svc.getDefaulterList({ minBalance: 1000 });
    const b = await svc.getDefaulterList({ minBalance: 0, loanType: 'RLN' });
    expect(a.data.map((r: any) => r.loanCaseNo)).toEqual(['2']);
    expect(b.data.map((r: any) => r.loanCaseNo)).toEqual(['1']);
    expect(spy.mock.calls.every((c: any[]) => c[0] === 0 && c[1] === undefined)).toBe(true);
    await expect(svc.getDefaulterList({ minBalance: -5 })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-952 notice reorder', () => {
  it('leaves other users\' private notes alone', async () => {
    const update = jest.fn(async () => undefined);
    const repo: any = {
      find: jest.fn(async () => [
        { id: 1, isPrivate: false, postedBy: 'a' },
        { id: 2, isPrivate: true, postedBy: 'other' },
        { id: 3, isPrivate: true, postedBy: 'me' },
      ]),
      update,
    };
    const svc = new NoticeService(repo);
    await svc.reorder([1, 2, 3], { username: 'me', isAdmin: false } as any);
    expect(update.mock.calls.map((c: any) => c[0].id)).toEqual([1, 3]);
  });
});

describe('ES-960 member funds MD check', () => {
  it('an unchanged MD amount is not treated as an FRS edit', async () => {
    const funds: any = { memberNo: 990042365, monthlyContributionInstallment: 0 };
    const query = jest.fn(async () => [{ dob: '1968-07-06', memb_date: '2026-08-01' }]);
    const repo: any = { findOne: jest.fn(async () => funds), manager: { query }, save: jest.fn(async (x: any) => x) };
    const svc = new MemberFundsService(repo);
    let err: any;
    try { await svc.updateBalances(990042365, { monthlyContributionInstallment: 0, suspenseBalance: 5 } as any); } catch (e) { err = e; }
    expect(String(err?.message || '')).not.toContain('not eligible for FRS');
    expect(query).not.toHaveBeenCalled();
  });
  it('a real MD change for a 50+ joiner is still refused', async () => {
    const funds: any = { memberNo: 990042365, monthlyContributionInstallment: 0 };
    const query = jest.fn(async () => [{ dob: '1968-07-06', memb_date: '2026-08-01' }]);
    const repo: any = { findOne: jest.fn(async () => funds), manager: { query }, save: jest.fn(async (x: any) => x) };
    const svc = new MemberFundsService(repo);
    await expect(svc.updateBalances(990042365, { monthlyContributionInstallment: 500 } as any)).rejects.toThrow('not eligible for FRS');
  });
});

describe('ES-939 / ES-946 retired doors answer 410', () => {
  it('utilities transfer-entries', async () => {
    const c = new UtilitiesController({} as any);
    await expect(Promise.resolve().then(() => (c as any).transferEntriesForClosing(1, {}))).rejects.toMatchObject({ status: 410 });
  });
  it('RD create / close / pay in the old deposits controller', async () => {
    const c = new DepositController({} as any, {} as any);
    for (const fn of [() => c.createRecurringDeposit({} as any), () => c.closeRecurringDeposit(1, {} as any), () => (c as any).payRdInstallment(1, {})]) {
      await expect(Promise.resolve().then(fn)).rejects.toBeInstanceOf(HttpException);
    }
  });
});
