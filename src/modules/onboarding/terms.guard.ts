import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** system_settings key: 'true' = a user who has not accepted the current terms is refused on every API except the ones below. */
export const TERMS_ENFORCE_KEY = 'terms.enforce';

/** Paths (after the API prefix) that stay open so a user can still read and accept the terms, log in and out, or check the license. */
const OPEN_PREFIXES = ['/onboarding', '/auth', '/license', '/health', '/client-logs'];
const SETTINGS_TTL_MS = 30 * 1000;
const ACCEPTED_TTL_MS = 60 * 1000;

/**
 * ES-924: the acceptance of the Terms and Conditions is enforced on the server, not only asked for by the screen.
 * Runs after JwtAuthGuard (needs req.user). Only acts when the setting `terms.enforce` is 'true' (default: off, so a
 * society that has not published its final wording is not locked out; turn it on with the same settings table the
 * terms version lives in). A user who has accepted the CURRENT version passes; everyone else gets 403 TERMS_NOT_ACCEPTED
 * until they accept it through POST /onboarding/terms/accept.
 */
@Injectable()
export class TermsGuard implements CanActivate {
  private settings: { at: number; enforce: boolean; version: string } | null = null;
  private accepted = new Map<string, number>(); // `${userId}|${version}` -> time of the last positive check

  constructor(private readonly ds: DataSource) {}

  private async loadSettings(): Promise<{ enforce: boolean; version: string }> {
    const now = Date.now();
    if (this.settings && now - this.settings.at < SETTINGS_TTL_MS) return this.settings;
    const rows: Array<{ key: string; value: string }> = await this.ds.query(
      `SELECT "key", "value" FROM system_settings WHERE "key" IN ('terms.enforce', 'terms.version')`,
    );
    const get = (k: string) => rows.find((r) => r.key === k)?.value ?? null;
    this.settings = { at: now, enforce: String(get(TERMS_ENFORCE_KEY) ?? '').trim().toLowerCase() === 'true', version: get('terms.version') || '1.0-draft' };
    return this.settings;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const user = req?.user;
    if (!user) return true; // @Public routes: nobody is signed in, nothing to check

    const { enforce, version } = await this.loadSettings();
    if (!enforce) return true;

    const path = String(req.path ?? req.url ?? '').replace(/^\/api\/v\d+/, '').split('?')[0];
    if (OPEN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return true;

    const userId = Number(user.userid ?? user.id);
    if (!Number.isInteger(userId)) return true;

    const key = `${userId}|${version}`;
    const seen = this.accepted.get(key);
    if (seen !== undefined && Date.now() - seen < ACCEPTED_TTL_MS) return true;

    const rows = await this.ds.query(`SELECT 1 FROM terms_acceptances WHERE user_id = $1 AND version = $2 LIMIT 1`, [userId, version]);
    if (rows.length > 0) {
      this.accepted.set(key, Date.now());
      return true;
    }
    throw new ForbiddenException({
      success: false,
      code: 'TERMS_NOT_ACCEPTED',
      version,
      message: 'You must read and accept the current Terms and Conditions before you continue.',
    });
  }
}
