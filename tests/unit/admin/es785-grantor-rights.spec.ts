// ES-785: nobody can hand out more than they hold (level, permissions, window rights, Transaction Auth).
import { ForbiddenException } from '@nestjs/common';
import { UserManagementService } from '../../../src/modules/admin/services/user-management.service';

const row = (id: number, level: string, o: any = {}) => ({
  userid: id, susername: `u${id}`, userLevel: { userlevel: level, userlevelid: id }, userlevelid: id, enableDisable: 'E', email: null, firstName: 'A', lastName: 'B',
  hasExplicitPermissions: true, permissions: [], isEnabled: true, canPassTransactions: false, passTransactionFlag: 'N', fullName: 'A B',
  dateOfCreation: new Date(), forceLogoutAt: null, ...o,
});

function mk(users: Record<number, any>, rights: Record<number, number[]> = {}, defaults: number[] = []) {
  const um: any = {
    findOne: jest.fn(async ({ where }: any) => users[where.userid] ?? null), find: jest.fn().mockResolvedValue([]),
    save: jest.fn(async (x) => x), remove: jest.fn(),
    createQueryBuilder: jest.fn(() => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(), getCount: jest.fn().mockResolvedValue(0), getOne: jest.fn().mockResolvedValue({ userlevelid: 9, userlevel: 'X' }) })),
  };
  const levelRepo: any = { createQueryBuilder: um.createQueryBuilder, find: jest.fn().mockResolvedValue([]), create: jest.fn((x) => x), save: jest.fn(async (x) => ({ userlevelid: 9, ...x })) };
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), manager: { create: jest.fn((_: any, x: any) => ({ ...x, permissions: [] })), save: jest.fn(async (x: any) => ({ ...x, userid: 100, userLevel: { userlevel: 'x' } })) }, query: jest.fn(async (sql: string) => (/MAX\(userid\)/.test(sql) ? [{ next_id: 100 }] : [])) };
  const ds: any = {
    createQueryRunner: jest.fn(() => qr),
    query: jest.fn(async (sql: string, p?: any[]) => {
      if (/FROM userrights WHERE userid/.test(sql)) return (rights[Number(p![0])] ?? []).map((menuid) => ({ menuid }));
      if (/FROM userleveldefaultrights/.test(sql)) return defaults.map((menuid) => ({ menuid }));
      if (/FROM menumaster WHERE menuid = ANY/.test(sql)) return (p![0] as number[]).map((menuid) => ({ menuid }));
      if (/JOIN userlevelmaster/.test(sql)) return [{ userlevel: users[Number(p![0])]?.userLevel?.userlevel ?? '' }];
      return [];
    }),
  };
  const svc = new UserManagementService({ create: (x: any) => x, save: async (x: any) => x } as any, um, levelRepo, { find: jest.fn(), save: jest.fn() } as any, ds, { assertNotReused: async () => undefined, recordHash: async () => undefined, recordCurrent: async () => undefined } as any);
  return { svc, um };
}

const actorOf = (id: number, role: string) => ({ id, username: `u${id}`, role });
const newUser = (o: any = {}) => ({ username: 'zqa_new', password: 'Abcdefg1', role: 'data_operator', ...o });

describe('ES-785 create: a person gives only what they hold', () => {
  const actorRow = row(79, 'DATA_OPERATOR', { permissions: ['manage_users', 'read_member'] });
  const t = () => mk({ 79: actorRow }, { 79: [1, 13] });

  it('refuses a higher level (the ticket: data operator creating a manager)', async () => {
    await expect(t().svc.createUser(newUser({ role: 'manager' }) as any, actorOf(79, 'data_operator'))).rejects.toThrow(/above your own level/);
  });
  it('refuses permissions the creator does not hold', async () => {
    await expect(t().svc.createUser(newUser({ permissions: ['manage_users', 'manage_system_config', 'delete_member', 'approve_loan'] }) as any, actorOf(79, 'data_operator'))).rejects.toThrow(/manage_system_config/);
  });
  it('refuses window rights the creator does not hold', async () => {
    await expect(t().svc.createUser(newUser({ menuIds: [1, 13, 40, 41] }) as any, actorOf(79, 'data_operator'))).rejects.toThrow(/window/);
  });
  it('refuses Transaction Auth when the creator has none', async () => {
    await expect(t().svc.createUser(newUser({ allowPassTransactions: true }) as any, actorOf(79, 'data_operator'))).rejects.toThrow(/Transaction Auth/);
  });
  it('allows a same-level user with a subset of permissions and windows', async () => {
    await expect(t().svc.createUser(newUser({ permissions: ['read_member'], menuIds: [1] }) as any, actorOf(79, 'data_operator'))).resolves.toBeDefined();
  });
  it('allows Transaction Auth when the creator holds it', async () => {
    const m = mk({ 79: row(79, 'MANAGER', { permissions: ['read_member'], passTransactionFlag: 'Y' }) }, { 79: [1] });
    await expect(m.svc.createUser(newUser({ role: 'clerk', allowPassTransactions: true }) as any, actorOf(79, 'manager'))).resolves.toBeDefined();
  });
  it('an administrator is not limited', async () => {
    const m = mk({ 1: row(1, 'ADMINISTRATOR') });
    await expect(m.svc.createUser(newUser({ role: 'manager', permissions: ['manage_system_config'], menuIds: [1, 2, 3], allowPassTransactions: true }) as any, actorOf(1, 'administrator'))).resolves.toBeDefined();
  });
});

describe('ES-785 edit: same limits, only what is newly added', () => {
  const actor = row(79, 'BRANCH_MANAGER', { permissions: ['manage_users', 'read_member'] });

  it('refuses to add a window the editor does not hold (the ticket step 2 / window rights)', async () => {
    const m = mk({ 79: actor, 5: row(5, 'CLERK', { permissions: ['read_member'] }) }, { 79: [1, 13], 5: [1] });
    await expect(m.svc.setUserMenuRights(5, [1, 13, 40], 79)).rejects.toThrow(/window/);
  });
  it('lets the editor save a person with the windows they already had, even ones the editor lacks', async () => {
    const m = mk({ 79: actor, 5: row(5, 'CLERK', { permissions: ['read_member'] }) }, { 79: [1, 13], 5: [1, 40] });
    await expect(m.svc.setUserMenuRights(5, [1, 40], 79)).resolves.toEqual({ userid: 5, count: 2 });
  });
  it('refuses to edit a person above the editor\'s own level', async () => {
    const m = mk({ 79: actor, 6: row(6, 'MANAGER') }, { 79: [1] });
    await expect(m.svc.updateUser(6, { isActive: false } as any, 79)).rejects.toThrow(/above your own/);
  });
  it('refuses to raise a person to a level above the editor', async () => {
    const m = mk({ 79: actor, 5: row(5, 'CLERK') });
    await expect(m.svc.updateUser(5, { role: 'manager' } as any, 79)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('refuses to add a permission the editor lacks, but keeps the ones already held', async () => {
    const m = mk({ 79: actor, 5: row(5, 'CLERK', { permissions: ['read_member', 'delete_member'] }) });
    await expect(m.svc.updateUser(5, { permissions: ['read_member', 'delete_member', 'manage_system_config'] } as any, 79)).rejects.toThrow(/manage_system_config/);
    await expect(m.svc.updateUser(5, { permissions: ['read_member', 'delete_member'] } as any, 79)).resolves.toBeDefined();
  });
  it('role endpoint is limited the same way', async () => {
    const m = mk({ 79: actor, 5: row(5, 'CLERK') });
    await expect(m.svc.updateUserRole(5, { role: 'manager' } as any, 79)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
