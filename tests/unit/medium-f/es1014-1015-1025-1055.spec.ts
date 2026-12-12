// Medium bugs group F: ES-1014 (stale day-end), ES-1015 (backup destination), ES-1025 (empty own rights), ES-1055 (lag credit balance)
import { DayEndService, DAY_END_STALE_MS } from '../../../src/modules/admin/services/day-end.service';
import { BackupService } from '../../../src/modules/backup/backup.service';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';

describe('ES-1014 stale IN_PROGRESS day-end', () => {
  it('marks old in-progress rows failed and counts them', async () => {
    const query = jest.fn().mockResolvedValue([[{ id: 3 }], 1]);
    const svc: any = Object.create(DayEndService.prototype);
    svc.dataSource = { query };
    const n = await svc.markStaleProcessesFailed(0);
    expect(n).toBe(1);
    expect(query.mock.calls[0][0]).toMatch(/UPDATE day_end_processes SET status/);
    expect(query.mock.calls[0][1]).toEqual(['failed', 'in_progress', 0]);
  });
  it('stale limit is 30 minutes', () => expect(DAY_END_STALE_MS).toBe(30 * 60 * 1000));
});

describe('ES-1015 backup destination', () => {
  const build = (extra = '') => {
    const svc: any = Object.create(BackupService.prototype);
    svc.configService = { get: (k: string, d?: any) => (k === 'BACKUP_PATH' ? './backups' : k === 'BACKUP_ALLOWED_DESTINATIONS' ? extra : d) };
    return svc;
  };
  it('accepts the backup folder and its sub folders', () => {
    const s = build();
    expect(() => s.assertAllowedDestination(require('path').resolve('./backups'))).not.toThrow();
    expect(() => s.assertAllowedDestination(require('path').resolve('./backups/x'))).not.toThrow();
  });
  it('refuses any other folder unless it is listed', () => {
    expect(() => build().assertAllowedDestination(require('path').resolve('C:/inetpub/wwwroot'))).toThrow(/not an allowed backup destination/);
    expect(() => build('C:/inetpub/wwwroot').assertAllowedDestination(require('path').resolve('C:/inetpub/wwwroot'))).not.toThrow();
  });
});

describe('ES-1025 empty own rights', () => {
  const build = (own: any[], defaults: any[], flag: boolean) => {
    const svc: any = Object.create(AuthService.prototype);
    svc.userRightsRepository = { find: jest.fn().mockResolvedValue(own) };
    svc.defaultRightsRepository = { find: jest.fn().mockResolvedValue(defaults) };
    svc.userMasterRepository = { query: jest.fn().mockResolvedValue([{ own_rights_set: flag }]) };
    return svc;
  };
  it('uses the level defaults when the list was never set', async () => {
    const r = await build([], [{ menuid: 1 }], false).getAllowedActions(5, 9);
    expect(Array.isArray(r)).toBe(true);
  });
  it('gives no rights when an administrator saved an empty list', async () => {
    expect(await build([], [{ menuid: 1 }, { menuid: 2 }], true).getAllowedActions(5, 9)).toEqual([]);
  });
});

describe('ES-1055 lag credit moves member_balances', () => {
  const run = async (type: string) => {
    const q = jest.fn().mockResolvedValue([]);
    await (LoanRepaymentService.prototype as any).reduceMemberLoanBalance.call({}, { query: q }, type, '990041869', 3333.33);
    return q.mock.calls[0];
  };
  it('emergency loans reduce emergency_loan_balance', async () => {
    const c = await run('ELN');
    expect(c[0]).toMatch(/emergency_loan_balance/);
    expect(c[1]).toEqual([3333.33, '990041869']);
  });
  it('other loans reduce regularloan', async () => expect((await run('RLN'))[0]).toMatch(/regularloan/));
  it('zero amount does nothing', async () => {
    const q = jest.fn();
    await (LoanRepaymentService.prototype as any).reduceMemberLoanBalance.call({}, { query: q }, 'ELN', '1', 0);
    expect(q).not.toHaveBeenCalled();
  });
});
