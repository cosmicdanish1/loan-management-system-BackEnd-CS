import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CreateUserDto } from '../../../src/modules/admin/dto/create-user.dto';
import { UpdateUserDto } from '../../../src/modules/admin/dto/update-user.dto';
import { UserManagementController } from '../../../src/modules/admin/controllers/user-management.controller';
import { RoleManagementService } from '../../../src/modules/admin/services/role-management.service';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';
import { ROLES_KEY } from '../../../src/modules/auth/decorators';

const base = { username: 'abc', email: 'a@b.co', password: 'Passw0rd!x1', firstName: 'A', lastName: 'B', role: 'user' };

describe('ES-790 name / avatar limits', () => {
  it('blank and over-long names and a 3 MB avatar are refused with a clear message', async () => {
    const bad = plainToInstance(CreateUserDto, { ...base, firstName: '   ', lastName: 'x'.repeat(51), avatar: 'a'.repeat(3_000_000) });
    const msgs = (await validate(bad)).flatMap((e) => Object.values(e.constraints ?? {}));
    expect(msgs.join('|')).toMatch(/First name cannot be blank/);
    expect(msgs.join('|')).toMatch(/Last name can be at most 50/);
    expect(msgs.join('|')).toMatch(/profile photo is too large/);
  });
  it('update refuses the same, and accepts normal values', async () => {
    const bad = plainToInstance(UpdateUserDto, { firstName: ' ', avatar: 'a'.repeat(800000) });
    expect((await validate(bad)).length).toBeGreaterThan(0);
    expect(await validate(plainToInstance(UpdateUserDto, { firstName: 'Ravi', lastName: 'K', avatar: 'data:image/png;base64,AAA' }))).toHaveLength(0);
  });
});

describe('ES-787 user routes follow the window right, not a fixed role list', () => {
  it.each(['createUser', 'findAllUsers', 'getRolePermissions', 'getUserMenuRights', 'setUserMenuRights', 'findUserById', 'updateUser'])('%s has no @Roles list', (m) => {
    expect(Reflect.getMetadata(ROLES_KEY, (UserManagementController.prototype as any)[m])).toBeUndefined();
  });
});

describe('ES-961 create user level', () => {
  const mk = (levels: any[]) => {
    const saved: any[] = [];
    const manager: any = { query: jest.fn(), find: jest.fn(async () => levels), create: (_e: any, o: any) => o, save: jest.fn(async (_e: any, o: any) => { saved.push(o); return o; }) };
    const ds: any = { transaction: async (fn: any) => fn(manager) };
    return { svc: new RoleManagementService({} as any, {} as any, {} as any, ds), saved };
  };
  it('creates the next id, upper-cased', async () => {
    const t = mk([{ userlevelid: 0, userlevel: 'SYSTEM' }, { userlevelid: 4, userlevel: 'CLERK' }]);
    await expect(t.svc.createUserLevel(' auditor ')).resolves.toMatchObject({ userlevelid: 5, userlevel: 'AUDITOR' });
  });
  it('refuses blank, odd and duplicate names', async () => {
    const t = mk([{ userlevelid: 1, userlevel: 'DATA_OPERATOR' }]);
    await expect(t.svc.createUserLevel('')).rejects.toThrow(/required/);
    await expect(t.svc.createUserLevel('a;drop')).rejects.toThrow(/only letters/);
    await expect(t.svc.createUserLevel('data operator')).rejects.toThrow(/already exists/);
  });
  it('a missing level id on Save is a 400, not a database error', async () => {
    await expect(mk([]).svc.updateDefaultRights({ userlevelid: undefined as any, menuIds: [] })).rejects.toThrow(/whole number/);
  });
});

describe('ES-803 / ES-807 loan sanction', () => {
  const run = (dto: any, appDate: any = '2026-12-01') => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/to_regclass/.test(sql)) return [{ t: null }];
        if (/FROM loan_pending lp/.test(sql)) return [{ loancaseno: 7, mbno: '5', loantype: 'RLN', applied_amt: 100000, flg_paid: 'N', app_date: appDate, disbursed: false }];
        return [];
      }),
    };
    const re: any = { isReagreementCase: jest.fn().mockResolvedValue(false) };
    return new LoanSanctionService(ds, re).updateLoanSanction('7', { sanctionedAmount: 50000, noOfInstallments: 60, ...dto });
  };
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());
  it('refuses 0.001 and below one rupee', async () => {
    await expect(run({ sanctionedAmount: 0.001 })).rejects.toThrow(/at most 2 decimal|at least 1/);
    await expect(run({ sanctionedAmount: 100.123 })).rejects.toThrow(/2 decimal/);
  });
  it('refuses 2099 and a date before the application date', async () => {
    await expect(run({ sanctionDate: '2099-01-01' })).rejects.toThrow(/after the working date/);
    await expect(run({ sanctionDate: '1990-01-01' })).rejects.toThrow(/before the application date/);
  });
});
