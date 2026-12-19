import { BadRequestException, ConflictException } from '@nestjs/common';
import { withDeadlockRetry, isDeadlock } from '../../../src/modules/shared/utils/deadlock-retry';
import { WingService } from '../../../src/modules/admin/services/wing.service';
import { DesignationService } from '../../../src/modules/admin/services/designation.service';
import { OfficeService } from '../../../src/modules/admin/services/office.service';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { UserManagementService } from '../../../src/modules/admin/services/user-management.service';

describe('ES-1138 deadlock retry', () => {
  it('retries a deadlock and then succeeds', async () => {
    const fn = jest.fn().mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' })).mockResolvedValue('ok');
    await expect(withDeadlockRetry(fn, 3, 1)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('recognises a deadlock inside a wrapped message', () => {
    expect(isDeadlock(new Error('Failed to save receipt: deadlock detected'))).toBe(true);
    expect(isDeadlock(new Error('duplicate key'))).toBe(false);
  });
  it('gives up after the attempts and throws the deadlock', async () => {
    const fn = jest.fn().mockRejectedValue(new Error('deadlock detected'));
    await expect(withDeadlockRetry(fn, 3, 1)).rejects.toThrow(/deadlock/);
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it('does not retry any other error', async () => {
    const fn = jest.fn().mockRejectedValue(new BadRequestException('bad'));
    await expect(withDeadlockRetry(fn, 3, 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('ES-1136 masters duplicates', () => {
  it('a wing code that differs only in capitals is refused', async () => {
    const repo: any = { findOne: jest.fn().mockResolvedValue(null), find: jest.fn().mockResolvedValue([{ wingId: 'RR9W1' }]), create: jest.fn((x) => x), save: jest.fn() };
    const svc: any = new (WingService as any)(repo, {} as any);
    await expect(svc.create({ wingId: 'rr9w1', wingName: 'x', state: 'MH' })).rejects.toBeInstanceOf(ConflictException);
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('a designation code that differs only in capitals is refused', async () => {
    const repo: any = { findOne: jest.fn().mockResolvedValue(null), find: jest.fn().mockResolvedValue([{ code: 'RR9D' }]), create: jest.fn((x) => x), save: jest.fn() };
    const svc: any = new (DesignationService as any)(repo, {} as any);
    await expect(svc.create({ code: 'rr9d', name: 'x' })).rejects.toBeInstanceOf(ConflictException);
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('an office with the same name in the same wing is refused', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/UPPER\(TRIM\(name\)\)/.test(sql)) return [{ officeno: 7 }];
      if (/MAX\(officeno\)/.test(sql)) return [{ next: 9 }];
      return [];
    });
    const runner: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: q };
    const ds: any = { createQueryRunner: () => runner };
    const svc: any = new (OfficeService as any)({} as any, ds);
    svc.assertWingExists = jest.fn();
    await expect(svc.create({ officeName: 'Pune', wingId: 'W1' })).rejects.toBeInstanceOf(ConflictException);
    expect(q.mock.calls.some((c: any[]) => /INSERT INTO division_master/.test(c[0]))).toBe(false);
  });
  it('an unknown window key for posting-date is a 400', async () => {
    const svc: any = new (UtilitiesService as any)({ query: jest.fn() }, ...Array(12).fill({}));
    await expect(svc.getPostingDate('NOPE')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-1129 forced sign-out cutoff', () => {
  it('is cut at the whole second so a token issued in that second is accepted', () => {
    const cut: Date = (UserManagementService as any).sessionCutoff();
    expect(cut.getTime() % 1000).toBe(0);
  });
});
