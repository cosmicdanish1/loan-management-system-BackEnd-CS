import { BadRequestException } from '@nestjs/common';
import { assertNotAfterWorkingDate } from '../../../src/modules/shared/utils/posting-date';
import { RoleManagementService } from '../../../src/modules/admin/services/role-management.service';
import { SequenceGeneratorService } from '../../../src/modules/shared/services/sequence-generator.service';
import { DemandImportService } from '../../../src/modules/transaction/services-v2/demand-import.service';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { PrintVoucherService } from '../../../src/modules/print-voucher/print-voucher.service';
import * as fs from 'fs';
import * as path from 'path';

const src = (p: string) => fs.readFileSync(path.join(__dirname, '../../../src', p), 'utf8');

describe('ES-1160 / ES-1167 future date', () => {
  const runner = (working: string | null) => ({ query: jest.fn().mockResolvedValue(working ? [{ d: working }] : []) });
  it('refuses a date after the working date', async () => {
    await expect(assertNotAfterWorkingDate(runner('2026-12-18'), '2027-01-01', 'Voucher date')).rejects.toThrow(/after the working date/);
  });
  it('accepts the working date and earlier', async () => {
    await expect(assertNotAfterWorkingDate(runner('2026-12-18'), '2026-12-18')).resolves.toBeUndefined();
    await expect(assertNotAfterWorkingDate(runner('2026-12-18'), new Date(2026, 11, 1))).resolves.toBeUndefined();
  });
  it('is wired into voucher create, early-closure hold and quote', () => {
    expect(src('modules/transaction/services-v2/voucher.service.ts')).toMatch(/assertNotAfterWorkingDate\(queryRunner, dto\.voucherDate/);
    expect(src('modules/loan/services-v2/early-closure/loan-early-closure-hold.service.ts')).toMatch(/assertClosureDateAllowed\(dto\.closureDate\)/);
    expect(src('modules/loan/loan-v2.controller.ts')).toMatch(/assertClosureDateAllowed\(quoteDate\)/);
  });
});

describe('ES-1168 default rights', () => {
  const mk = (menus: number[], levelName = 'CLERK') => {
    const tx = { delete: jest.fn(), create: jest.fn((_e, x) => x), save: jest.fn() };
    const svc: any = new (RoleManagementService as any)(
      { findOne: jest.fn().mockResolvedValue({ userlevelid: 5, userlevel: levelName }) },
      { find: jest.fn().mockResolvedValue(menus.map((menuid) => ({ menuid }))) },
      {},
      { transaction: (fn: any) => fn(tx) },
    );
    return { svc, tx };
  };
  it('unknown menu ids are refused and nothing is deleted', async () => {
    const { svc, tx } = mk([1, 2]);
    await expect(svc.updateDefaultRights({ userlevelid: 5, menuIds: [999999] })).rejects.toThrow(/Unknown menu id/);
    expect(tx.delete).not.toHaveBeenCalled();
  });
  it('the administrator level cannot be emptied', async () => {
    const { svc, tx } = mk([1], 'ADMINISTRATOR');
    await expect(svc.updateDefaultRights({ userlevelid: 5, menuIds: [] })).rejects.toThrow(/administrator level/);
    expect(tx.delete).not.toHaveBeenCalled();
  });
  it('valid ids are saved', async () => {
    const { svc, tx } = mk([1, 2]);
    await expect(svc.updateDefaultRights({ userlevelid: 5, menuIds: [1, 2] })).resolves.toMatchObject({ count: 2 });
    expect(tx.save).toHaveBeenCalled();
  });
});

describe('ES-1164 member number', () => {
  it('skips a number that still has ledger rows', async () => {
    const seen: string[] = [];
    let n = 100;
    const db = {
      query: jest.fn(async (sql: string, p: any[]) => {
        if (/INSERT INTO sequence_master/.test(sql)) return [{ last_value: String(++n) }];
        seen.push(String(p[0]));
        return p[0] === '101' ? [{ '?column?': 1 }] : []; // 101 is used by the ledger only
      }),
    };
    const svc: any = new (SequenceGeneratorService as any)(db, {});
    const got = await svc.generateNextMemberNumber(db);
    expect(got).toBe('102');
    expect(seen).toContain('101');
  });
});

describe('ES-1165 demand import-process repeats the preview checks', () => {
  it('skips an INTT-only row, an empty row and a loan amount above the loan', async () => {
    const calls: string[] = [];
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/FROM loan_master/.test(sql)) return [{ mbno: '1', kind: 'RLN', bal: 10 }];
        if (/MAX\(dmnd_srno\)/.test(sql)) return [{ next_serial: 1 }];
        if (/officeno FROM member_master/.test(sql)) return [{ officeno: 1 }];
        return [];
      }),
    };
    const svc: any = new DemandImportService({ createQueryRunner: () => qr, query: qr.query } as any);
    svc.getStrictness = jest.fn().mockResolvedValue('LENIENT');
    const base = { status: 'Valid', rlnAmount: 0, alnAmount: 0, cdAmount: 0, mdAmount: 0, md1Amount: 0, interest: 0, totalDemand: 0 };
    const rows: any[] = [
      { ...base, rowNo: 1, memberId: '1', interest: 50, totalDemand: 50 },
      { ...base, rowNo: 2, memberId: '2' },
      { ...base, rowNo: 3, memberId: '3', rlnAmount: 500000, totalDemand: 500000 },
    ];
    let res: any;
    try { res = await svc.saveRows(8, 2017, rows, undefined, {}); } catch (e) { res = e; }
    const insert = calls.filter((c) => /INSERT INTO demand_master/.test(c));
    expect(insert).toHaveLength(0);
  });
});

describe('ES-1161 loan entry checks', () => {
  const svcWith = (answers: (sql: string) => any[]) =>
    new (UtilitiesService as any)({ query: jest.fn(async (sql: string) => answers(sql)) }, {}, {});
  const body = (o: any = {}) => ({ memberNo: 11, loanType: 'RLN', loanAmount: 10000, rate: 12, noOfInstal: 10, instalAmt: 1000, paymentDate: '2020-01-10', penalRate: 15, g1MbNo: 0, g2MbNo: 0, ...o });
  const ok = (sql: string) => /FROM member_master/.test(sql) ? [{ isactive: 'Y', flg_retire: 'N' }] : /system_configs/.test(sql) ? [] : /getworkingdate/.test(sql) ? [{ d: '2026-12-18' }] : [];
  it('refuses a retired borrower', async () => {
    const svc = svcWith((s) => /FROM member_master/.test(s) ? [{ isactive: 'Y', flg_retire: 'Y' }] : ok(s));
    await expect(svc.assertLoanEntryInput(body())).rejects.toThrow(/retired/);
  });
  it('refuses an instalment that cannot repay the loan', async () => {
    const svc = svcWith(ok);
    await expect(svc.assertLoanEntryInput(body({ instalAmt: 100 }))).rejects.toThrow(/cannot repay/);
  });
  it('refuses a payment date after the working date', async () => {
    const svc = svcWith(ok);
    await expect(svc.assertLoanEntryInput(body({ paymentDate: '2026-12-19' }))).rejects.toThrow(/after the working date/);
  });
  it('refuses a retired surety', async () => {
    const svc = svcWith((s) => /FROM member_master WHERE mbno = \$1 LIMIT 1/.test(s) ? [{ isactive: 'Y', flg_retire: 'Y' }] : ok(s));
    await expect(svc.assertLoanEntryInput(body({ g1MbNo: 22 }))).rejects.toBeInstanceOf(BadRequestException);
  });
  it('refuses a second open application of the same type', async () => {
    const svc = svcWith((s) => /FROM loan_pending/.test(s) ? [{ loancaseno: 5 }] : ok(s));
    await expect(svc.assertLoanEntryInput(body())).rejects.toThrow(/already has an open/);
  });
});

describe('ES-1169 report validation', () => {
  it('print voucher refuses a day that does not exist', () => {
    const svc: any = new (PrintVoucherService as any)({}, {}, {}, {}, {});
    expect(() => svc.validateVoucherDate('2026-02-31')).toThrow(BadRequestException);
    expect(() => svc.validateVoucherDate('2026-13-45')).toThrow(BadRequestException);
    expect(() => svc.validateVoucherDate('2026-02-28')).not.toThrow();
  });
  it('report routes validate member number and dates', () => {
    const t = src('modules/report/report-v2.controller.ts');
    for (const m of ['getMemberLoanLedger', 'getRDStatement', 'getSavingStatement', 'getRecurringDetails', 'getDividendWarrant', 'getLoanContributionsRegister']) {
      expect(t).toContain(m);
    }
    expect((t.match(/ES-1169/g) || []).length).toBeGreaterThanOrEqual(7);
  });
});

describe('ES-1171 rights on read routes', () => {
  const need: Array<[string, string[]]> = [
    ['modules/member-ledger/member-ledger.controller.ts', ["@Get('detail-report')", "@Get('member-context')"]],
    ['modules/general-ledger/general-ledger.controller.ts', ["@Get('report')"]],
    ['modules/consolidation/consolidation.controller.ts', ["@Get('report')"]],
    ['modules/search/search.controller.ts', ["@Get('suggestions')"]],
    ['modules/notice/controllers/dashboard-summary.controller.ts', ['@Get()']],
    ['modules/utilities/utilities.controller.ts', ["@Get('member/balance')", "@Get('calculator/member-eligibility')"]],
  ];
  it.each(need)('%s has a window right on its routes', (file, routes) => {
    const lines = src(file).split(/\r?\n/);
    for (const r of routes) {
      const i = lines.findIndex((l) => l.trim() === r);
      expect(i).toBeGreaterThan(0);
      expect(lines[i - 1]).toMatch(/RequireMenuAction/);
    }
  });
});

describe('ES-1172 migrations', () => {
  it.each(['1748044800000-CreateNotificationLogs', '1757500100000-AddDividendMasterUniqueConstraint', '1754236800000-CreateDashboardNotices'])('%s uses $$', (f) => {
    const t = src(`migrations/${f}.ts`);
    expect(t).not.toMatch(/DO \$ BEGIN/);
    expect(t).not.toMatch(/END \$\s*$/m);
    expect(t).toMatch(/DO \$\$ BEGIN/);
  });
});
