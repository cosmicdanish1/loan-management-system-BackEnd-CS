import { DashboardService, percent } from '../../../src/modules/mobile/admin/dashboard.service';

describe('dashboard (ES-238)', () => {
  it('gives no percentage when there is nothing to divide by', () => {
    expect(percent(0, 0)).toBeNull();
    expect(percent(1, 3)).toBe(33.3);
  });
  it('works out adoption and activation code success from what is recorded', async () => {
    const ds = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('AS "lockedOrBlocked"')) return [{ members: 200, activated: 5 }];
        if (sql.includes(`'30 days' AND left(event`)) return [{ event: 'ACTIVATE', ok: 3, failed: 1, serverErrors: 0 }];
        return [{}];
      }),
    };
    const out = await new DashboardService(ds as any).summary();
    expect(out.totals.adoptionPercent).toBe(2.5);
    expect(out.activationCode).toEqual({ ok: 3, failed: 1, successPercent: 75 });
  });
});
