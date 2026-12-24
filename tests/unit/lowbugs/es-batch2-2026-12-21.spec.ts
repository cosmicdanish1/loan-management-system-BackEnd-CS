import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BoundedIntQueryPipe } from '../../../src/common/pipes/query-parse.pipes';
import { RoleManagementService } from '../../../src/modules/admin/services/role-management.service';
import { LoginBodyGuard } from '../../../src/modules/auth/guards/login-body.guard';
import { PrintVoucherController } from '../../../src/modules/print-voucher/print-voucher.controller';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { BalanceService } from '../../../src/modules/utility/services/balance.service';
import * as fs from 'fs';
import * as path from 'path';

// ES-1102 / ES-961 / ES-1169 / ES-1017 / ES-921 / ES-949 / ES-1021 / ES-898 (batch 2, 2026-12-21)

describe('ES-1102 BoundedIntQueryPipe: a missing query value uses the default', () => {
  const pipe = new BoundedIntQueryPipe('offset', 0, 0, 100);
  it('undefined, empty and NaN (what the global pipe makes of a missing number) give the default', () => {
    expect(pipe.transform(undefined)).toBe(0);
    expect(pipe.transform('')).toBe(0);
    expect(pipe.transform(Number.NaN)).toBe(0);
    expect(new BoundedIntQueryPipe('limit', 100, 1, 500).transform(Number.NaN)).toBe(100);
  });
  it('a real value is kept and bounds still apply', () => {
    expect(pipe.transform('5')).toBe(5);
    expect(pipe.transform(7)).toBe(7);
    expect(() => pipe.transform('abc')).toThrow(BadRequestException);
    expect(() => pipe.transform('101')).toThrow(/100 or less/);
    expect(() => pipe.transform(-1)).toThrow(/0 or more/);
  });
});

describe('ES-961 role defaults: a level beyond the smallint is "not found", not a database error', () => {
  const svc = (): any => {
    const s: any = Object.create(RoleManagementService.prototype);
    s.userLevelRepository = { findOne: jest.fn(async () => null) };
    s.defaultRightsRepository = { find: jest.fn(async () => [{ menuid: 1 }]) };
    return s;
  };
  it('update with userlevelid 99999 -> NotFound before any query', async () => {
    const s = svc();
    await expect(s.updateDefaultRights({ userlevelid: 99999, menuIds: [1] })).rejects.toThrow(NotFoundException);
    expect(s.userLevelRepository.findOne).not.toHaveBeenCalled();
  });
  it('update with a normal unknown level -> NotFound', async () => {
    await expect(svc().updateDefaultRights({ userlevelid: 77, menuIds: [1] })).rejects.toThrow(/not found/);
  });
  it('read of rights for 99999 is empty without touching the table', async () => {
    const s = svc();
    expect(await s.getDefaultRights(99999)).toEqual([]);
    expect(s.defaultRightsRepository.find).not.toHaveBeenCalled();
    expect(await s.getDefaultRights(3)).toEqual([1]);
  });
});

describe('ES-1017 login: wrong-typed username / password is a 400 before passport', () => {
  const ctx = (body: any): any => ({ switchToHttp: () => ({ getRequest: () => ({ body }) }) });
  const guard = new LoginBodyGuard();
  it('refuses an object, array, number and boolean', () => {
    expect(() => guard.canActivate(ctx({ username: { a: 1 }, password: ['x'] }))).toThrow(/username must be a string/);
    expect(() => guard.canActivate(ctx({ username: 'u', password: ['x'] }))).toThrow(/password must be a string/);
    expect(() => guard.canActivate(ctx({ username: 12345, password: true }))).toThrow(BadRequestException);
  });
  it('lets text (and a missing field, which passport answers as before) through', () => {
    expect(guard.canActivate(ctx({ username: 'admin', password: 'secret1' }))).toBe(true);
    expect(guard.canActivate(ctx({}))).toBe(true);
  });
  it('the login route uses the guard before the passport guard; implicit conversion is off', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/modules/auth/auth.controller.ts'), 'utf8');
    expect(src).toMatch(/UseGuards\(LoginBodyGuard, (?:PhoneOwnerGuard, )?AuthGuard\('local'\)\)/);
    expect(fs.readFileSync(path.join(__dirname, '../../../src/main.ts'), 'utf8')).toMatch(/enableImplicitConversion: false/);
  });
});

describe('ES-1169 print-voucher by-date lists refuse an impossible date range', () => {
  const svc: any = { getAllVoucherReferences: jest.fn(async () => []), getAllJournalVoucherReferences: jest.fn(async () => []) };
  const ctrl = new PrintVoucherController(svc);
  it('2026-02-31 / 2026-13-45 is a 400 on both lists', async () => {
    await expect(ctrl.getAllVoucherReferences(undefined, '2026-02-31', '2026-13-45')).rejects.toThrow(/fromDate must be a valid date/);
    await expect(ctrl.getAllJournalVoucherReferences(undefined, undefined, '2026-13-45')).rejects.toThrow(/toDate must be a valid date/);
  });
  it('real dates and no range still list', async () => {
    await expect(ctrl.getAllVoucherReferences('2026-08-24', '2026-08-01', '2026-08-31')).resolves.toEqual([]);
    await expect(ctrl.getAllVoucherReferences()).resolves.toEqual([]);
  });
});

describe('ES-949 defaulter list: one calculation, minBalance / loanType filtered in memory', () => {
  it('different minBalance values never start another calculation; negative is a 400', async () => {
    const svc: any = new LoanReportsService({ query: jest.fn() } as any, {} as any);
    const compute = jest.spyOn(svc, 'computeDefaulters').mockResolvedValue({
      rows: [
        { balance: 500, loanType: 'RLN', loanCaseNo: 1 }, { balance: 5000, loanType: 'ALN', loanCaseNo: 2 }, { balance: 90000, loanType: 'RLN', loanCaseNo: 3 },
      ], unresolved: 0,
    });
    expect((await svc.getDefaulterList({ minBalance: 1000 })).metadata.totalCount).toBe(2);
    expect((await svc.getDefaulterList({ minBalance: 100000 })).metadata.totalCount).toBe(0);
    expect((await svc.getDefaulterList({ minBalance: 0, loanType: 'ALN' })).metadata.totalCount).toBe(1);
    expect(compute.mock.calls.every((c) => c[0] === 0 && c[1] === undefined)).toBe(true);
    await expect(svc.getDefaulterList({ minBalance: -5 })).rejects.toThrow(/cannot be negative/);
  });
});

describe('ES-921 all-accounts statement: each head has its own running balance', () => {
  it('a loan debit, a cash credit and a share credit never share a balance', async () => {
    const rows = [
      { code: 'A1002', trans_type: 'DR', trans_amt: 1000000, trans_date: '2026-11-02', trans_no: 1, narration: 'loan' },
      { code: 'A1001', trans_type: 'CR', trans_amt: 900000, trans_date: '2026-11-02', trans_no: 2, narration: 'cash' },
      { code: 'L1001', trans_type: 'CR', trans_amt: 50000, trans_date: '2026-11-02', trans_no: 3, narration: 'share' },
    ];
    const q = jest.fn(async (sql: string) => {
      if (/FROM member_master/i.test(sql)) return [{ mbno: 1, name: 'M' }];
      if (/GROUP BY code/.test(sql)) return [{ code: 'A1001', balance: 28237 }];
      if (/FROM headmaster/.test(sql)) return [];
      if (/FROM ledger/.test(sql) && /ORDER BY trans_date/.test(sql)) return rows;
      return [];
    });
    const svc: any = Object.create(BalanceService.prototype);
    svc.dataSource = { query: q };
    svc.findMember = async () => ({ mbno: 1, name: 'M' });
    const out: any = await svc.generateAccountStatement({ memberId: 1, fromDate: '2026-11-01', toDate: '2026-12-09' });
    const byCode = Object.fromEntries(out.heads.map((h: any) => [h.headCode, h]));
    expect(byCode.A1002.closingBalance).toBe(-1000000);
    expect(byCode.A1001.closingBalance).toBe(928237);
    expect(byCode.L1001.closingBalance).toBe(50000);
  });
});

describe('ES-1021 rejecter is logged, not "admin"', () => {
  it('voucher.service passes the real rejecter', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/modules/transaction/services-v2/voucher.service.ts'), 'utf8');
    expect(src).toMatch(/actor: rejectedBy \|\| 'admin'/);
  });
});

describe('ES-898 / ES-1018 migration files', () => {
  it('the unique-key migration covers the four keyless tables and is guarded', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/migrations/1797033600000-UniqueKeysForKeylessSystemTables.ts'), 'utf8');
    for (const t of ['userrights', 'userleveldefaultrights', 'logintime', 'userinfo']) expect(src).toContain(`'${t}'`);
    expect(src).toContain('to_regclass');
  });
  it('no two migration files share a timestamp', () => {
    const files = fs.readdirSync(path.join(__dirname, '../../../src/migrations')).filter((f) => /^\d{13}-/.test(f));
    const stamps = files.map((f) => f.slice(0, 13));
    expect(new Set(stamps).size).toBe(stamps.length);
  });
});
