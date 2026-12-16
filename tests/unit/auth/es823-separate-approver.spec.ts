import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PassAuthorityGuard } from '../../../src/modules/auth/guards/pass-authority.guard';
import { AuditLogService } from '../../../src/common/logging/audit.service';

// ES-823: the maker of a voucher cannot pass or reverse it, unless RULE_PASS_SELF_APPROVAL = ALLOW (then it is audit-logged).
function mk(opts: { makers: string[]; mode?: string; marked?: boolean; cfgFails?: boolean }) {
  const ds: any = {
    query: jest.fn(async (sql: string) => {
      if (/FROM usermaster/.test(sql)) return [{ userlevelid: 1, pass_transaction_flag: 'Y' }];
      if (/DISTINCT username FROM transactions/.test(sql)) return opts.makers.map((username) => ({ username }));
      if (/FROM system_configs/.test(sql)) { if (opts.cfgFails) throw new Error('boom'); return opts.mode ? [{ value: opts.mode }] : []; }
      return [];
    }),
  };
  const auth: any = { getAllowedActions: jest.fn().mockResolvedValue(null) };
  const reflector = { get: (k: string) => (k === 'requirePassAuthority' ? true : k === 'requireSeparateApprover' ? (opts.marked ?? true) : undefined) } as unknown as Reflector;
  return { guard: new PassAuthorityGuard(reflector, ds, auth), ds };
}
const ctx = (path = '/pass/V1', username = 'akshay', voucherNo = 'V1') => ({
  getHandler: () => 'h',
  switchToHttp: () => ({ getRequest: () => ({ user: { id: 5, username }, params: { voucherNo }, path }) }),
}) as any;

describe('ES-823 maker-checker (separate approver)', () => {
  let rec: jest.SpyInstance;
  beforeEach(() => { rec = jest.spyOn(AuditLogService, 'record').mockImplementation(() => undefined); });
  afterEach(() => rec.mockRestore());

  it('refuses to let the maker pass their own voucher (case-insensitive name match)', async () => {
    await expect(mk({ makers: ['Akshay'] }).guard.canActivate(ctx())).rejects.toMatchObject({ response: { code: 'SELF_APPROVAL_NOT_ALLOWED' } });
  });
  it('refuses to let the maker reverse their own voucher, and says so', async () => {
    const err: any = await mk({ makers: ['akshay'] }).guard.canActivate(ctx('/reverse/V1')).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.response.message).toMatch(/cannot reverse it yourself/);
  });
  it('lets another user pass a voucher made by someone else', async () => {
    expect(await mk({ makers: ['clerk1'] }).guard.canActivate(ctx())).toBe(true);
  });
  it('blocks when the voucher has lines from several makers and the user is one of them', async () => {
    await expect(mk({ makers: ['clerk1', 'akshay'] }).guard.canActivate(ctx())).rejects.toThrow(ForbiddenException);
  });
  it('ALLOW lets the maker through and writes an audit entry naming the voucher', async () => {
    expect(await mk({ makers: ['akshay'], mode: 'ALLOW' }).guard.canActivate(ctx())).toBe(true);
    expect(rec).toHaveBeenCalledTimes(1);
    expect(String(rec.mock.calls[0][2])).toMatch(/SELF-APPROVAL.*V1/);
  });
  it('any value other than ALLOW (or no row) still blocks', async () => {
    await expect(mk({ makers: ['akshay'], mode: 'maybe' }).guard.canActivate(ctx())).rejects.toThrow(ForbiddenException);
    await expect(mk({ makers: ['akshay'] }).guard.canActivate(ctx())).rejects.toThrow(ForbiddenException);
  });
  it('an unreadable setting falls back to BLOCK', async () => {
    await expect(mk({ makers: ['akshay'], cfgFails: true }).guard.canActivate(ctx())).rejects.toThrow(ForbiddenException);
  });
  it('is not applied to endpoints without the marker (reject keeps working for the maker)', async () => {
    expect(await mk({ makers: ['akshay'], marked: false }).guard.canActivate(ctx())).toBe(true);
  });
  it('an unknown voucher is left for the service to report', async () => {
    expect(await mk({ makers: [] }).guard.canActivate(ctx())).toBe(true);
  });
});
