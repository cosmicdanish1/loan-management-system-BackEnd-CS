/**
 * ES-244: how the member API has behaved in the last hour, kept in memory (it starts again with the server).
 * A request that carries CF-Connecting-IP came in through the Cloudflare tunnel.
 */
const HOUR = 3600_000;
const MAX = 5000;

export class MobileTraffic {
  private rows: Array<{ at: number; ms: number; status: number; path: string }> = [];
  private tunnelAt: number | null = null;

  constructor(private readonly slowMs = 2000, private readonly now: () => number = Date.now) {}

  record(path: string, status: number, ms: number, viaTunnel: boolean): void {
    const at = this.now();
    if (viaTunnel) this.tunnelAt = at;
    this.rows.push({ at, ms, status, path: path.replace(/\/\d+(?=\/|$)/g, '/:id').slice(0, 120) });
    if (this.rows.length > MAX) this.rows.shift();
  }

  summary() {
    const since = this.now() - HOUR;
    const rows = this.rows.filter((r) => r.at >= since);
    // 503 is the queue asking a member to wait, counted as busy and not as a fault
    const errors = rows.filter((r) => r.status >= 500 && r.status !== 503).length;
    const slow = rows.filter((r) => r.ms >= this.slowMs);
    return {
      requests: rows.length,
      errors,
      errorPercent: rows.length ? Math.round((errors * 1000) / rows.length) / 10 : 0,
      busy: rows.filter((r) => r.status === 503).length,
      slowMs: this.slowMs,
      slow: slow.length,
      slowest: [...slow].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => ({ path: r.path, ms: r.ms, status: r.status, at: new Date(r.at).toISOString() })),
      lastTunnelAt: this.tunnelAt ? new Date(this.tunnelAt).toISOString() : null,
    };
  }
}

export const mobileTraffic = new MobileTraffic();

/** Times every /mobile request. Runs before the queue, so waiting time counts. */
export function mobileTrafficMiddleware(req: any, res: any, next: () => void): void {
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  if (req.method !== 'OPTIONS' && /^\/api\/[^/]+\/mobile(\/|$)/.test(path)) {
    const start = Date.now();
    res.once('finish', () => mobileTraffic.record(path, res.statusCode, Date.now() - start, !!req.headers?.['cf-connecting-ip']));
  }
  next();
}
