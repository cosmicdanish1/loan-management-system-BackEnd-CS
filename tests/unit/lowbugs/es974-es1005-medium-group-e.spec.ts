import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../../../src/modules/shared/utils/posting-date', () => ({
  resolvePostingDate: jest.fn(async () => ({ date: '2026-12-10', mode: 'WORKING', source: 'working-date' })),
  assertPostingDateOpen: jest.fn(async () => undefined),
  getWorkingDateText: jest.fn(async () => '2026-08-25'),
  postingDateAsDate: (d: string) => new Date(`${d}T00:00:00`),
}));
jest.mock('../../../src/modules/shared/utils/voucher-utils', () => ({ generateVoucherNo: jest.fn(async () => 'J-100') }));
jest.mock('../../../src/modules/shared/utils/ledger-lock', () => ({ lockLedgerIds: jest.fn(async () => undefined), lockNextId: jest.fn(async () => undefined) }));

import { MemberReportsService } from '../../../src/modules/report/services-v2/member-reports.service';
import { DividendReportsService } from '../../../src/modules/report/services-v2/dividend-reports.service';
import { FinancialStatementsService } from '../../../src/modules/report/services-v2/financial-statements.service';
import { InterestService } from '../../../src/modules/interest/interest.service';
import { LoanQueryService } from '../../../src/modules/loan/services-v2/loan-query.service';
import { SystemHealthMonitoringService } from '../../../src/modules/utility/services/system-health-monitoring.service';
import { FinancialYearService } from '../../../src/modules/admin/services/financial-year.service';
import { assertPostingDateOpen } from '../../../src/modules/shared/utils/posting-date';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, '../../../src', rel), 'utf8');

describe('ES-974 Yearly Member Statement', () => {
  it('refuses text member numbers with a clear message', async () => {
    const svc = new MemberReportsService({ query: jest.fn() } as any);
    await expect(svc.getYearlyMemberStatement({ fromDate: '2026-04-01', toDate: '2026-12-01', fromMemberNo: 'abc', toMemberNo: '5' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('reads the ledger-based figures and applies the To date', async () => {
    const query = jest.fn(async (sql: string) => (/society_details/.test(sql) ? [{}] : []));
    const svc = new MemberReportsService({ query } as any);
    await svc.getYearlyMemberStatement({ fromDate: '2026-04-01', toDate: '2026-11-30', fromMemberNo: '9', toMemberNo: '3' });
    const [sql, params] = query.mock.calls[0] as any[];
    expect(sql).toContain('fundsmaster');
    expect(sql).toContain('loan_master');
    expect(sql).not.toContain('member_balances');
    expect(params).toEqual([3, 9, '2026-11-30']);
  });
});

describe('ES-975 Share Warrant', () => {
  it('refuses text member numbers', async () => {
    const svc = new DividendReportsService({ query: jest.fn() } as any);
    await expect(svc.getShareWarrant({ memberFrom: 'x', memberTo: '1' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('computes shares as on the date and returns the date as DD-Mon-YYYY', async () => {
    const query = jest.fn(async () => [{ mbno: '5', memberName: 'A B', pfno: '1', officeno: '2', shareAmount: '50000' }]);
    const svc = new DividendReportsService({ query } as any);
    const rows = await svc.getShareWarrant({ memberFrom: '9', memberTo: '1', warrantDate: '2026-08-26' });
    const [sql, params] = query.mock.calls[0] as any[];
    expect(sql).toContain('L1001');
    expect(params).toEqual([1, 9, '2026-08-26']);
    expect(rows[0].warrantDate).toBe('26-Aug-2026');
  });
});

describe('ES-979 balance sheet totals', () => {
  it('keeps heads with an opening balance and no movement in the totals when zero-transaction heads are hidden', async () => {
    const rows = [
      { head_code: 'L1', head_name: 'Share', opening_balance: '-100', debit: '0', credit: '0', closingbalance: '100', maincd: 1 },
      { head_code: 'L2', head_name: 'Fund', opening_balance: '-50', debit: '0', credit: '10', closingbalance: '60', maincd: 1 },
      { head_code: 'A1', head_name: 'Cash', opening_balance: '160', debit: '5', credit: '5', closingbalance: '160', maincd: 2 },
    ];
    const svc = new FinancialStatementsService({ query: jest.fn(async () => rows) } as any);
    const res: any = await (svc as any).computeBalanceSheet('2026-08-25', true, false);
    expect(res.data.liabilities.map((r: any) => r.headCode)).toEqual(['L2']); // the display still hides L1
    expect(res.data.totals.totalLiabilities).toBe(160);
    expect(res.data.totals.totalAssets).toBe(160);
    expect(res.data.totals.difference).toBe(0);
  });
});

describe('ES-984 interest history and validation', () => {
  it('maps the real period and type from the raw column aliases, newest period first', async () => {
    const qb: any = {
      leftJoin: () => qb, select: () => qb, groupBy: () => qb,
      getRawMany: async () => [
        { im_id: '4', im_inttype: 'SB', im_frdt: new Date(2026, 3, 1), im_todt: new Date(2026, 5, 30), im_rate: '4.0000', totalAmount: '10', memberCount: '2' },
        { im_id: '10', im_inttype: 'MD', im_frdt: new Date(2026, 7, 1), im_todt: new Date(2026, 11, 31), im_rate: '5.0000', totalAmount: '20', memberCount: '3' },
      ],
    };
    const svc: any = Object.create(InterestService.prototype);
    svc.interestMasterRepository = { createQueryBuilder: () => qb };
    const rows = await svc.getInterestHistory();
    expect(rows.map((r: any) => r.id)).toEqual(['10', '4']);
    expect(rows[0]).toMatchObject({ intType: 'MD', fromDate: '2026-08-01', toDate: '2026-12-31', memberCount: 3 });
  });

  it('refuses a period that ends after the working date', async () => {
    const svc: any = Object.create(InterestService.prototype);
    svc.dataSource = { manager: { query: jest.fn() } };
    svc.interestMasterRepository = { findOne: jest.fn() };
    const res = await svc.validateInterestParameters({ fromDate: '2030-01-01', toDate: '2030-03-31', interestRate: 4, accountType: 'SB' });
    expect(res.valid).toBe(false);
  });
});

describe('ES-985 consolidation chain follows other loan types', () => {
  it('ends at the open loan of another type', async () => {
    const loans: Record<string, any> = {
      '20061': { loancaseno: '20061', loantype: 'ALN', loan_amt: '1', balance: '0', payment_date: null, consolidated_into_loancaseno: '21055' },
      '21055': { loancaseno: '21055', loantype: 'ELN', loan_amt: '2', balance: '251130', payment_date: null, consolidated_into_loancaseno: null },
    };
    const query = jest.fn(async (sql: string, params: any[]) => {
      if (/consolidated_into_loancaseno::text = \$2/.test(sql)) return Object.values(loans).filter(l => l.consolidated_into_loancaseno === params[1] && l.loancaseno !== params[1]).map(l => ({ loancaseno: l.loancaseno }));
      if (/FROM loan_master WHERE mbno = \$1 AND loancaseno::text = \$2/.test(sql)) return loans[params[1]] ? [loans[params[1]]] : [];
      return [];
    });
    const svc = new (LoanQueryService as any)({ query } as any, {} as any);
    const res: any = await (svc as any).getConsolidationChain('20061', '610033240', 'ALN');
    expect(res.links.map((l: any) => l.loancaseno)).toEqual(['20061', '21055']);
    expect(res.links[1]).toMatchObject({ loantype: 'ELN', isActive: true });
  });
});

describe('ES-991 system health', () => {
  it('measures heap use against the V8 limit and clears an alert once the condition is gone', async () => {
    const svc: any = new SystemHealthMonitoringService({} as any, {} as any);
    const app = await svc.getApplicationHealthMetrics();
    expect(app.memoryUsage.percentage).toBeLessThan(90);

    const metrics = (pct: number) => ({ database: { connectionStatus: 'OK', dataIntegrity: { status: 'OK' } }, application: { memoryUsage: { percentage: pct }, errorRate: 0 } });
    await svc.checkForAlerts(metrics(95));
    expect(svc.activeAlerts.filter((a: any) => !a.resolved)).toHaveLength(1);
    await svc.checkForAlerts(metrics(40));
    expect(svc.activeAlerts.filter((a: any) => !a.resolved)).toHaveLength(0);
    expect(svc.activeAlerts[0].resolvedAt).toBeInstanceOf(Date);
  });
});

describe('ES-998 financial year balance transfer', () => {
  const makeSvc = (calls: any[]) => {
    const runner: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string, params?: any[]) => {
        calls.push({ sql, params });
        if (/FROM headmaster WHERE code/.test(sql) && /SELECT code, head_name/.test(sql)) return [{ code: params![0], head_name: 'H' }];
        if (/is_root/.test(sql)) return [{ is_root: false, has_children: false }];
        if (/MAX\(trans_no/.test(sql)) return [{ next: '7' }];
        if (/MAX\(ledgerid/.test(sql)) return [{ next: '70' }];
        if (/MAX\(id\)/.test(sql)) return [{ n: '3' }];
        return [];
      }),
    };
    return new FinancialYearService({} as any, { createQueryRunner: () => runner } as any);
  };

  it('writes both legs with one trans_no and one voucher number, plus a voucher header', async () => {
    const calls: any[] = [];
    await makeSvc(calls).performBalanceTransfer({ fromAccount: 'A1', toAccount: 'L1', amount: 100, transferDate: '2026-03-31' }, 'admin');
    const legs = calls.filter(c => /INSERT INTO ledger/.test(c.sql));
    expect(legs).toHaveLength(2);
    expect(legs[0].params[1]).toBe(legs[1].params[1]);
    expect(legs[0].params[7]).toBe('J-100');
    expect(legs[1].params[7]).toBe('J-100');
    expect(calls.some(c => /INSERT INTO vouchers/.test(c.sql))).toBe(true);
  });

  it('is refused when the day is closed', async () => {
    (assertPostingDateOpen as jest.Mock).mockRejectedValueOnce(new BadRequestException('closed'));
    await expect(makeSvc([]).performBalanceTransfer({ fromAccount: 'A1', toAccount: 'L1', amount: 100, transferDate: '2020-01-01' }, 'admin'))
      .rejects.toThrow(/closed/);
  });
});

describe('ES-997 / ES-1005 window rights are on the routes', () => {
  it('RD windows accept their own right', () => {
    expect(src('modules/rd/controllers/rd-repayment.controller.ts')).toContain("'RD_REPAYMENT'");
    expect(src('modules/rd/controllers/rd-member-config.controller.ts')).toContain("'RD_MEMBER_SETUP'");
    expect(src('modules/rd/controllers/rd-balance-events.controller.ts')).toContain("'RD_WITHDRAWAL'");
  });
  it('the unguarded routes now carry a right', () => {
    expect(src('modules/transaction/demand-report.controller.ts')).toContain("RequireMenuAction('PRINT_MEMBERS_DEMAND_LIST')");
    expect(src('modules/transaction/short-recovery.controller.ts')).toContain("RequireMenuAction('MODIFY_SHORT_RECOVERY')");
    const cd = src('modules/transaction/compulsory-deposit.controller.ts');
    expect((cd.match(/ES-1005/g) || []).length).toBe(3);
    expect((src('modules/member/member-v2.controller.ts').match(/SIGNATURE_SCANNING'\) \/\/ ES-1005/g) || []).length).toBe(2);
  });
});

describe('ES-978 / ES-980 / ES-983 / ES-1001 query shape', () => {
  it('Defaulter List reads the last repayment, not the disbursement date', () => {
    const t = src('modules/report/services-v2/loan-reports.service.ts');
    expect(t).toContain('MAX(r.payment_date) FROM loan_repayment_ledger r');
    expect(t).not.toContain('loan.payment_date AS last_payment_date');
  });
  it('Interest Statement skips the member-0 closing transfer', () => {
    expect(src('modules/report/services-v2/loan-reports.service.ts')).toContain('COALESCE(mbno, 0) <> 0');
  });
  it('Day-Book [CD] uses one predicate and no voucher-type clause', () => {
    const t = src('modules/daybook/daybook.service.ts');
    expect(t).not.toContain('cdVoucherType');
  });
  it('penal override is written by member + case + type', () => {
    expect(src('modules/transaction/services-v2/pass-transaction.service.ts')).toContain('WHERE mbno = $3 AND loancaseno::text = $2 AND loantype = $4');
  });
});

describe('ES-991 (rest) unmeasured metrics, hours, working date', () => {
  it('shows unmeasured metrics as null, not as a real-looking zero', async () => {
    const svc: any = new SystemHealthMonitoringService({} as any, {} as any);
    const app = await svc.getApplicationHealthMetrics();
    expect(app.activeUsers).toBeNull();
    const sys = svc.getSystemResourceMetrics();
    expect(sys.network).toEqual({ bytesReceived: null, bytesSent: null, connectionsActive: null });
    expect(sys.cpu.usage).toBeNull(); // first sample: nothing to compare with
    const again = svc.getSystemResourceMetrics();
    expect(again.cpu.usage === null || typeof again.cpu.usage === 'number').toBe(true);
    expect(sys.disk.total === null || sys.disk.total > 0).toBe(true);
  });

  it('business metrics are counted on the working date', async () => {
    const query = jest.fn(async () => [{}]);
    const svc: any = new SystemHealthMonitoringService({} as any, { query } as any);
    await svc.getBusinessHealthMetrics();
    const bizCall = query.mock.calls.find((c: any[]) => /daily_transactions/.test(String(c[0]))) as any[];
    expect(bizCall[0]).not.toMatch(/trans_date >= CURRENT_DATE/);
    expect(bizCall[1]).toEqual(['2026-08-25']);
  });

  it('hours must be a whole number from 1 to 8760', async () => {
    const { UtilityController } = require('../../../src/modules/utility/utility.controller');
    const sys = { getHealthHistory: jest.fn(() => []), getAllAlerts: jest.fn(() => []) };
    const c = Object.create(UtilityController.prototype);
    c.systemHealthMonitoringService = sys;
    for (const bad of ['abc', '-5', '0', '2.5', '99999']) await expect(Promise.resolve().then(() => c.getHealthHistory(bad))).rejects.toBeInstanceOf(BadRequestException);
    await c.getAllAlerts('48');
    expect(sys.getAllAlerts).toHaveBeenCalledWith(48);
    await c.getAllAlerts(undefined);
    expect(sys.getAllAlerts).toHaveBeenCalledWith(24);
  });
});
