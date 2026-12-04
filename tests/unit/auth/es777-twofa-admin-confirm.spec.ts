import { ForbiddenException } from '@nestjs/common';
import { TwoFaController } from '../../../src/modules/auth/twofa/twofa.controller';

// ES-777: reset / unlock / reset-loan of another user's 2FA need the acting admin's password + approver code first.
const mk = (confirm: jest.Mock) => {
  const twofa: any = {
    assertCanManageTarget: jest.fn(), confirmAdminOperation: confirm,
    adminReset: jest.fn(), adminResetLoan: jest.fn(), clearLock: jest.fn(),
  };
  return { ctl: new (TwoFaController as any)(twofa, {} as any) as TwoFaController, twofa };
};
const admin: any = { id: 7, username: 'boss' };
const calls: Array<[string, (c: any, b: any) => Promise<any>, string]> = [
  ['reset', (c, b) => c.adminReset(admin, 5, b), 'adminReset'],
  ['unlock', (c, b) => c.adminUnlock(admin, 5, b), 'clearLock'],
  ['reset-loan', (c, b) => c.adminResetLoan(admin, 5, b), 'adminResetLoan'],
];

describe.each(calls)('ES-777 2FA admin %s', (_n, run, action) => {
  it('asks the acting admin for password and code, then acts', async () => {
    const t = mk(jest.fn().mockResolvedValue(undefined));
    await run(t.ctl, { password: 'pw', code: '123456' });
    expect(t.twofa.confirmAdminOperation).toHaveBeenCalledWith({ id: 7 }, 'pw', '123456');
    expect((t.twofa as any)[action]).toHaveBeenCalled();
  });
  it('a missing body is passed on as empty, and nothing is changed when the check refuses', async () => {
    const t = mk(jest.fn().mockRejectedValue(new ForbiddenException('Enter your password and a current approver code.')));
    await expect(run(t.ctl, undefined)).rejects.toThrow(ForbiddenException);
    expect(t.twofa.confirmAdminOperation).toHaveBeenCalledWith({ id: 7 }, '', '');
    expect((t.twofa as any)[action]).not.toHaveBeenCalled();
  });
});
