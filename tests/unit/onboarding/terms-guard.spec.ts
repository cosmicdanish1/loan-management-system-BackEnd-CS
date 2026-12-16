import { ForbiddenException } from '@nestjs/common';
import { TermsGuard } from '../../../src/modules/onboarding/terms.guard';

// ES-924: the terms acceptance is enforced by the server when terms.enforce = 'true'
function make(opt: { enforce?: string | null; version?: string; accepted?: boolean } = {}) {
  const query = jest.fn(async (sql: string, _p?: any[]) => {
    if (/FROM system_settings/.test(sql)) {
      const rows: any[] = [];
      if (opt.enforce !== null && opt.enforce !== undefined) rows.push({ key: 'terms.enforce', value: opt.enforce });
      if (opt.version) rows.push({ key: 'terms.version', value: opt.version });
      return rows;
    }
    if (/FROM terms_acceptances/.test(sql)) return opt.accepted ? [{ '?column?': 1 }] : [];
    return [];
  });
  return { guard: new TermsGuard({ query } as any), query };
}
const ctx = (path = '/api/v1/members', user: any = { userid: 7 }, type = 'http') =>
  ({ getType: () => type, switchToHttp: () => ({ getRequest: () => ({ path, user }) }) }) as any;

describe('onboarding/TermsGuard (ES-924)', () => {
  it('does nothing while terms.enforce is not true (default)', async () => {
    for (const enforce of [undefined, null, 'false', '']) {
      const t = make({ enforce });
      await expect(t.guard.canActivate(ctx())).resolves.toBe(true);
      expect(t.query.mock.calls.some((c: any[]) => /terms_acceptances/.test(c[0]))).toBe(false);
    }
  });
  it('refuses a user who has not accepted the current version with 403 TERMS_NOT_ACCEPTED', async () => {
    const t = make({ enforce: 'true', version: '2.0', accepted: false });
    const err: any = await t.guard.canActivate(ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toMatchObject({ code: 'TERMS_NOT_ACCEPTED', version: '2.0', success: false });
  });
  it('checks acceptance of the CURRENT version for this user', async () => {
    const t = make({ enforce: 'true', version: '2.0', accepted: true });
    await expect(t.guard.canActivate(ctx('/api/v1/members', { userid: 7 }))).resolves.toBe(true);
    expect(t.query.mock.calls.find((c: any[]) => /terms_acceptances/.test(c[0]))[1]).toEqual([7, '2.0']);
  });
  it('uses the draft version when none has been published', async () => {
    const t = make({ enforce: 'true', accepted: true });
    await t.guard.canActivate(ctx());
    expect(t.query.mock.calls.find((c: any[]) => /terms_acceptances/.test(c[0]))[1]).toEqual([7, '1.0-draft']);
  });
  it('keeps the onboarding, auth, license and health routes open so the terms can be read and accepted', async () => {
    for (const p of ['/api/v1/onboarding/terms', '/api/v1/onboarding/terms/accept', '/api/v1/auth/logout', '/api/v1/license/status', '/api/v1/health']) {
      await expect(make({ enforce: 'true', accepted: false }).guard.canActivate(ctx(p))).resolves.toBe(true);
    }
    // a look-alike path is NOT open
    await expect(make({ enforce: 'true', accepted: false }).guard.canActivate(ctx('/api/v1/onboardingx/data'))).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('lets public routes (nobody signed in) and non-http contexts through', async () => {
    await expect(make({ enforce: 'true' }).guard.canActivate(ctx('/api/v1/members', null))).resolves.toBe(true);
    await expect(make({ enforce: 'true' }).guard.canActivate(ctx('/x', { userid: 1 }, 'ws'))).resolves.toBe(true);
  });
  it('an accepted user is not looked up again on every request (cached for a minute)', async () => {
    const t = make({ enforce: 'true', accepted: true });
    await t.guard.canActivate(ctx()); await t.guard.canActivate(ctx());
    expect(t.query.mock.calls.filter((c: any[]) => /terms_acceptances/.test(c[0])).length).toBe(1);
  });
});
