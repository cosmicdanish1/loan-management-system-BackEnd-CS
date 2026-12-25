import { MobileTraffic } from '../../../src/modules/mobile/admin/mobile-traffic';

describe('member API traffic (ES-244)', () => {
  it('counts the last hour only, and a busy reply is not an error', () => {
    let now = 0;
    const t = new MobileTraffic(2000, () => now);
    t.record('/api/v1/mobile/home', 500, 10, false);
    now = 2 * 3600_000;
    t.record('/api/v1/mobile/loans/42', 200, 2500, true);
    t.record('/api/v1/mobile/home', 503, 20, false);
    t.record('/api/v1/mobile/home', 500, 20, false);
    const s = t.summary();
    expect(s).toMatchObject({ requests: 3, errors: 1, errorPercent: 33.3, busy: 1, slow: 1 });
    expect(s.slowest[0].path).toBe('/api/v1/mobile/loans/:id');
    expect(s.lastTunnelAt).toBe(new Date(now).toISOString());
  });
});
