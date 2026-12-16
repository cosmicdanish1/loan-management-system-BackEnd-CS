import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { OfficeService } from '../../../src/modules/admin/services/office.service';
import { WingService } from '../../../src/modules/admin/services/wing.service';
import { DesignationService } from '../../../src/modules/admin/services/designation.service';
import { CastCategoryService } from '../../../src/modules/admin/services/cast-category.service';
import { MemberFundsService } from '../../../src/modules/admin/services/member-funds.service';
import { MemberBalanceService } from '../../../src/modules/admin/services/member-balance.service';
import { MemberAdminService } from '../../../src/modules/admin/services/member-admin.service';

const repo = (o: any = {}) => ({
  find: jest.fn().mockResolvedValue([]), findOne: jest.fn().mockResolvedValue(null), create: jest.fn((x) => ({ ...x })),
  save: jest.fn(async (x) => x), delete: jest.fn().mockResolvedValue({ affected: 1 }), ...o,
}) as any;
const dsCount = (n: number) => ({ query: jest.fn().mockResolvedValue([{ n }]) }) as any;

describe('admin/OfficeService', () => {
  it('findOne 404', async () => { await expect(new OfficeService(repo(), dsCount(0)).findOne(1)).rejects.toThrow(NotFoundException); });
  it('remove 409 while members belong to the office', async () => {
    await expect(new OfficeService(repo(), dsCount(3)).remove(5)).rejects.toThrow(/3 member/);
  });
  it('remove 404 when nothing was deleted', async () => {
    await expect(new OfficeService(repo({ delete: jest.fn().mockResolvedValue({ affected: 0 }) }), dsCount(0)).remove(5)).rejects.toThrow(NotFoundException);
  });
  it('remove succeeds when unused', async () => { await expect(new OfficeService(repo(), dsCount(0)).remove(5)).resolves.toBeUndefined(); });
});

describe('admin/WingService', () => {
  it('findOne 404', async () => { await expect(new WingService(repo(), dsCount(0)).findOne('1')).rejects.toThrow(NotFoundException); });
  it('create with an existing wing id is refused', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue({ wingId: '1' }) });
    await expect(new WingService(r, dsCount(0)).create({ wingId: '1', name: 'x' } as any)).rejects.toThrow(ConflictException);
  });
  it('remove 409 while members use it', async () => { await expect(new WingService(repo(), dsCount(2)).remove('1')).rejects.toThrow(ConflictException); });
  it('remove passes the id as text parameter', async () => {
    const ds = dsCount(0); await new WingService(repo(), ds).remove('7');
    expect(ds.query.mock.calls[0][1]).toEqual(['7']);
  });
});

describe('admin/DesignationService', () => {
  it('findAll orders by code', async () => {
    const r = repo(); await new DesignationService(r, { query: jest.fn().mockResolvedValue([]) } as any).findAll();
    expect(r.find).toHaveBeenCalledWith({ order: { code: 'ASC' } });
  });
  it('findAll adds how many members hold each designation (by code or name, any letter case)', async () => {
    const r = repo({ find: jest.fn().mockResolvedValue([{ code: 'CLERK', name: 'Clerk' }, { code: 'D1', name: 'Manager' }, { code: 'X', name: 'X' }]) });
    const ds = { query: jest.fn().mockResolvedValue([{ k: 'CLERK', n: 203 }, { k: 'MANAGER', n: 5 }]) };
    expect((await new DesignationService(r, ds as any).findAll()).map((d) => d.memberCount)).toEqual([203, 5, 0]);
  });
  it('create trims the code and name', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue(null) });
    await new DesignationService(r, dsCount(0)).create({ code: ' A1 ', name: ' Clerk ' } as any);
    expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ code: 'A1', name: 'Clerk' }));
  });
  it('findOne 404', async () => { await expect(new DesignationService(repo(), {} as any).findOne('A')).rejects.toThrow(NotFoundException); });
  it('create with an existing code is refused', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue({ code: 'A', name: 'OLD' }) });
    await expect(new DesignationService(r, dsCount(0)).create({ code: 'A', name: 'NEW' } as any)).rejects.toThrow(ConflictException);
  });
  it('remove 404 when nothing deleted', async () => {
    await expect(new DesignationService(repo({ delete: jest.fn().mockResolvedValue({ affected: 0 }) }), dsCount(0)).remove('A')).rejects.toThrow(NotFoundException);
  });
  it('a designation that members use cannot be deleted', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue({ code: 'A' }) });
    await expect(new DesignationService(r, dsCount(2)).remove('A')).rejects.toThrow(/2 member/);
    expect(r.delete).not.toHaveBeenCalled();
  });
});

describe('admin/CastCategoryService', () => {
  it('findOne 404', async () => { await expect(new CastCategoryService(repo()).findOne(1)).rejects.toThrow(NotFoundException); });
  it('create with an existing id is refused', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue({ id: 1, name: 'OLD' }) });
    await expect(new CastCategoryService(r).create({ id: 1, name: 'NEW' } as any)).rejects.toThrow(ConflictException);
  });
  it('update merges', async () => {
    const r = repo({ findOne: jest.fn().mockResolvedValue({ id: 1, name: 'A' }) });
    expect(await new CastCategoryService(r).update(1, { name: 'B' } as any)).toMatchObject({ name: 'B' });
  });
  it('remove 404', async () => {
    await expect(new CastCategoryService(repo({ delete: jest.fn().mockResolvedValue({ affected: 0 }) })).remove(1)).rejects.toThrow(NotFoundException);
  });
});

describe('admin/MemberFundsService', () => {
  const mk = (member?: any, existing?: any) => {
    const r = repo({ findOne: jest.fn().mockResolvedValue(existing ?? null), manager: { query: jest.fn().mockResolvedValue(member ? [member] : []) } });
    return { svc: new MemberFundsService(r), r };
  };
  it('findByMember: a member that does not exist is a 404 (ES-986)', async () => {
    const { svc } = mk();
    await expect(svc.findByMember(999999999)).rejects.toThrow(/not found/);
  });
  it('findByMember returns zero defaults for a member without a row', async () => {
    const { svc, r } = mk({ mbno: 5 }); r.query = jest.fn().mockResolvedValue([{ loantype: 'RLN', op: 0, inst: 3674 }]);
    expect(await svc.findByMember(5)).toMatchObject({ memberNo: 5, monthlyContributionInstallment: 0, sharesInstallment: 0, rlnAmt: 3674, elnAmt: 0 });
  });
  it('getMemberList returns text member numbers', async () => {
    const { svc, r } = mk(); r.find.mockResolvedValue([{ memberNo: 1 }, { memberNo: 2 }]);
    expect(await svc.getMemberList()).toEqual(['1', '2']);
  });
  it('a member who joined at 50+ may only have the 2 rupee contribution', async () => {
    const { svc } = mk({ dob: '1960-01-01', memb_date: '2020-01-01' });
    await expect(svc.updateBalances(5, { monthlyContributionInstallment: 100 } as any)).rejects.toThrow(BadRequestException);
  });
  it('the 2 rupee contribution is allowed for a 50+ member', async () => {
    const { svc } = mk({ dob: '1960-01-01', memb_date: '2020-01-01' });
    await expect(svc.updateBalances(5, { monthlyContributionInstallment: 2 } as any)).resolves.toBeDefined();
  });
  it('a member under 50 may have any contribution', async () => {
    const { svc } = mk({ dob: '1990-01-01', memb_date: '2020-01-01' });
    await expect(svc.updateBalances(5, { monthlyContributionInstallment: 100 } as any)).resolves.toBeDefined();
  });
  it('updating the funds of a member that does not exist is refused (no orphan row)', async () => {
    const { svc } = mk(undefined, undefined);
    await expect(svc.updateBalances(987654321, { sharesInstallment: 5 } as any)).rejects.toThrow(NotFoundException);
  });
  it('opening balances of an existing funds row cannot be changed (history from the legacy)', async () => {
    const { svc, r } = mk({ dob: '1990-01-01' }, { memberNo: 5, compulsoryDepositOpeningBalance: 1000, sharesOpeningBalance: 50 });
    await expect(svc.updateBalances(5, { compulsoryDepositOpeningBalance: 2000 } as any)).rejects.toThrow(/Opening balances cannot be changed/);
    expect(r.save).not.toHaveBeenCalled();
    // the same value sent back is fine
    await expect(svc.updateBalances(5, { compulsoryDepositOpeningBalance: 1000, sharesInstallment: 9 } as any)).resolves.toBeDefined();
  });
  it('a changed RD/CD installment is also written to RD/CD Member Setup (new history row from the 1st of the month)', async () => {
    const { svc, r } = mk({ dob: '1990-01-01' }, { memberNo: 5, compulsoryDepositInstallment: 200 });
    r.manager.query = jest.fn(async (sql: string) => (/FROM yearend/.test(sql) ? [{ yearcode: 3 }] : /FROM rd_member_config/.test(sql) ? [{ amount: 200 }] : [{ dob: '1990-01-01' }]));
    await svc.updateBalances(5, { compulsoryDepositInstallment: 500 } as any);
    const ins = r.manager.query.mock.calls.find((c: any[]) => /INSERT INTO rd_member_config/.test(c[0]));
    expect(ins[1].slice(0, 3)).toEqual(['5', 3, 500]); expect(String(ins[1][3])).toMatch(/^\d{4}-\d{2}-\d{2}$/); // the 4th value is the date the new row starts from
    expect(ins[0]).toMatch(/MODIFY MEMBER BALANCE/);
    // unchanged amount: nothing is written
    r.manager.query.mockClear(); (r.findOne as jest.Mock).mockResolvedValue({ memberNo: 5, compulsoryDepositInstallment: 500 });
    await svc.updateBalances(5, { compulsoryDepositInstallment: 500 } as any);
    expect(r.manager.query.mock.calls.some((c: any[]) => /INSERT INTO rd_member_config/.test(c[0]))).toBe(false);
  });
  it('Regular / Emergency loan boxes come from the latest RLN / ALN loan, not from the md1 / md2 columns', async () => {
    const { svc, r } = mk({}, { memberNo: 5, rlnOpBal: 3531, rlnAmt: 17, elnOpBal: 9, elnAmt: 9, sharesInstallment: 4 });
    r.query = jest.fn().mockResolvedValue([{ loantype: 'RLN', op: 0, inst: 3674 }, { loantype: 'ALN', op: 0, inst: 500 }]);
    expect(await svc.findByMember(5)).toMatchObject({ rlnOpBal: 0, rlnAmt: 3674, elnOpBal: 0, elnAmt: 500, sharesInstallment: 4 });
    expect(r.query.mock.calls[0][0]).toMatch(/FROM loan_master/);
    r.query = jest.fn().mockResolvedValue([]);
    expect(await svc.findByMember(5)).toMatchObject({ rlnOpBal: 0, rlnAmt: 0, elnOpBal: 0, elnAmt: 0 });
  });
  it('the loan boxes are never saved (they would overwrite the member FRS-2 / MD2 columns)', async () => {
    const { svc, r } = mk({ dob: '1990-01-01' }, { memberNo: 5, rlnAmt: 17 });
    await svc.updateBalances(5, { sharesInstallment: 9, rlnAmt: 3674, rlnOpBal: 1, elnAmt: 500, elnOpBal: 2 } as any);
    const saved = (r.save as jest.Mock).mock.calls.at(-1)[0];
    expect(saved).toMatchObject({ sharesInstallment: 9, rlnAmt: 17 });
    expect(saved.elnAmt).toBeUndefined(); expect(saved.rlnOpBal).toBeUndefined();
  });
  it('updating existing funds merges into the row', async () => {
    const { svc } = mk({ dob: '1990-01-01' }, { memberNo: 5, sharesInstallment: 1 });
    expect(await svc.updateBalances(5, { sharesInstallment: 9 } as any)).toMatchObject({ sharesInstallment: 9 });
  });
});

describe('admin/MemberBalanceService + MemberAdminService', () => {
  it('findOne 404', async () => { await expect(new MemberBalanceService(repo()).findOne(5)).rejects.toThrow(NotFoundException); });
  it('update of a member without balances row creates one for a REAL member only', async () => {
    const r = repo(); r.manager = { query: jest.fn().mockResolvedValue([]) };
    await expect(new MemberBalanceService(r).update(987654321, { shareBalance: 5 } as any)).rejects.toThrow(NotFoundException);
  });
  // ES-900: the transfer writes member_master inside one transaction
  const officeRepo = (member: any[], wings: any[]) => {
    const writes: any[] = [];
    const em = { query: jest.fn(async (sql: string, p: any[]) => {
      if (/FROM member_master/.test(sql)) return member;
      if (/FROM division_master/.test(sql)) return wings;
      if (/UPDATE member_master/.test(sql)) { writes.push(p); return []; }
      return [];
    }) };
    const r = repo(); r.manager = { transaction: (fn: any) => fn(em) };
    return { r, writes };
  };
  it('updateOffice 404 for an unknown member', async () => {
    await expect(new MemberAdminService(officeRepo([], [{ wingno: 1 }]).r).updateOffice(5, '2')).rejects.toThrow(NotFoundException);
  });
  it('updateOffice refuses an office that does not exist', async () => {
    await expect(new MemberAdminService(officeRepo([{ mbno: 5, officeno: 1, wingno: 1 }], []).r).updateOffice(5, '9')).rejects.toThrow(/does not exist/);
  });
  it('updateOffice changes the office and keeps the wing the new office has', async () => {
    const { r, writes } = officeRepo([{ mbno: 5, officeno: 1, wingno: 1 }], [{ wingno: 1 }, { wingno: 2 }]);
    expect(await new MemberAdminService(r).updateOffice(5, '2')).toMatchObject({ officeId: '2', wingNo: 1, previousOfficeId: '1' });
    expect(writes).toEqual([[5, 2, 1]]);
  });
  it('updateOffice refuses when the member is held by two rows', async () => {
    await expect(new MemberAdminService(officeRepo([{ mbno: 5 }, { mbno: 5 }], [{ wingno: 1 }]).r).updateOffice(5, '2')).rejects.toThrow(/more than one row/);
  });
});
