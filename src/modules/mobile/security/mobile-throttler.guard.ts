import { ExecutionContext, ForbiddenException, HttpException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectThrottlerOptions, InjectThrottlerStorage, ThrottlerGuard, ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import { BlocklistService } from './blocklist.service';
import { MobileStatusService } from '../status/mobile-status.service';

/** ES-913: true when version a is lower than version b (1.2.3 style; missing parts count as 0). */
export function versionBelow(a: string, b: string): boolean {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/**
 * Rate limit for the mobile routes only (ES-217). Used as @UseGuards(MobileThrottlerGuard) on mobile controllers,
 * with its own limits from MOBILE_THROTTLE_LIMIT / MOBILE_THROTTLE_TTL (see MobileModule).
 *
 * It is deliberately NOT a global guard: desktop staff must never be rate limited because of the app, and only
 * /api/v1/mobile is published to the internet. The tracker is the real client IP (req.ip, correct behind the tunnel
 * thanks to `trust proxy` in main.ts). Strict routes (activation, login) add their own @Throttle(...) later.
 *
 * It also refuses callers that staff blocked in the Control Center (a phone or an IP, ES-243) before any other work.
 */
@Injectable()
export class MobileThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    @Optional() private readonly blocklist?: BlocklistService,
    @Optional() private readonly status?: MobileStatusService,
  ) {
    super(options, storageService, reflector);
  }

  private statusCache: { at: number; value: any } | null = null;

  /** ES-913: maintenance mode and the minimum app version are enforced on the data and sign-in routes (status and config stay open). */
  private async enforceAppState(req: any): Promise<void> {
    if (!this.status) return;
    const url = String(req?.originalUrl || req?.url || '');
    if (/\/mobile\/(status|config)(\/|\?|$)/.test(url)) return;
    if (!this.statusCache || Date.now() - this.statusCache.at > 10_000) {
      try { this.statusCache = { at: Date.now(), value: await this.status.getStatus() }; } catch { return; }
    }
    const st = this.statusCache.value;
    if (st?.maintenance?.enabled) {
      throw new ServiceUnavailableException({ statusCode: 503, code: 'MAINTENANCE', message: st.maintenance.message || 'The app is under maintenance. Please try again later.' });
    }
    const platform = String(req?.headers?.['x-platform'] || '').toLowerCase();
    const version = String(req?.headers?.['x-app-version'] || '');
    const min = st?.app?.[platform]?.minSupportedVersion;
    if (version && min && versionBelow(version, min)) {
      throw new HttpException({ statusCode: 426, code: 'UPDATE_REQUIRED', message: 'Please update the app to continue.', storeUrl: st.app[platform].storeUrl }, 426);
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.enforceAppState(context.switchToHttp().getRequest());
    if (this.blocklist) {
      const req = context.switchToHttp().getRequest();
      // ES-908: the device id also comes in the body of login / refresh / activate; a blocked phone must not pass by leaving the header out
      const header = req?.headers?.['x-device-id'];
      const bodyId = req?.body?.deviceId;
      for (const device of [header, bodyId]) {
      if (await this.blocklist.isBlocked(req?.ip, typeof device === 'string' && device ? device : undefined)) {
        throw new ForbiddenException({ statusCode: 403, code: 'ACCESS_BLOCKED', message: 'Access from this phone or network is blocked. Please contact the society.' });
      }
      }
    }
    return super.canActivate(context);
  }
}
