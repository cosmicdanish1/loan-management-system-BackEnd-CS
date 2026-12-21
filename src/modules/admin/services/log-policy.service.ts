import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { AuditLogService } from '../../../common/logging/audit.service';
import { LogRetentionService } from '../../../common/logging/log-retention.service';
import {
  POLICY_FIELDS, PolicyValidationError, defaultLogPolicy, getLogPolicy, saveLogPolicy, savedLogPolicy, validatePolicyPatch,
} from '../../../common/logging/log-policy';

/** The developer PIN, as SHA-256. Same value the Settings page has always checked; set DEVELOPER_PIN_SHA256 in .env to change it. */
const DEFAULT_PIN_SHA256 = '27ed5b43a1c87bdf97934b51528c17cf26f3e34ba4328041da951caad6dcd884';
const TOKEN_MINUTES = 15;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

/** ES-1170: backend side of the Log Policy window. Reading is for administrators; saving needs the developer PIN,
 *  checked HERE (the browser check in Settings only hides a screen), which gives a short-lived token tied to the user. */
@Injectable()
export class LogPolicyService {
  private readonly fails = new Map<string, { count: number; until: number }>();

  constructor(private readonly config: ConfigService, private readonly retention: LogRetentionService) {}

  private secret(): string {
    return String(this.config.get('JWT_SECRET') ?? '');
  }

  private sign(user: string, exp: number): string {
    const body = `${user}.${exp}`;
    const mac = crypto.createHmac('sha256', this.secret()).update(`log-policy:${body}`).digest('base64url');
    return `${Buffer.from(body).toString('base64url')}.${mac}`;
  }

  /** Throws 403 unless the token is valid, unexpired and was issued to this same user. */
  assertDeveloper(token: string | undefined, user: string): void {
    const deny = () => { throw new HttpException('Developer PIN required: unlock first.', HttpStatus.FORBIDDEN); };
    if (!token || !this.secret()) return deny();
    const [b64, mac] = token.split('.');
    let body = '';
    try { body = Buffer.from(b64 ?? '', 'base64url').toString(); } catch { return deny(); }
    const dot = body.lastIndexOf('.');
    const who = body.slice(0, dot);
    const exp = Number(body.slice(dot + 1));
    if (!who || !Number.isFinite(exp) || who !== user || exp < Date.now()) return deny();
    const expected = this.sign(who, exp).split('.')[1];
    const a = Buffer.from(mac ?? ''); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return deny();
  }

  /** True when the developer PIN is right. Wrong PINs are counted and locked per user, like unlock(). Used by Kova AI's switch-back-on for administrators. */
  verifyPin(pin: string, user: string): boolean {
    try { this.unlock(pin, user); return true; } catch (e) { if (e instanceof HttpException && e.getStatus() === HttpStatus.TOO_MANY_REQUESTS) throw e; return false; }
  }

  unlock(pin: string, user: string): { token: string; expiresInSeconds: number } {
    const lock = this.fails.get(user);
    if (lock && lock.until > Date.now() && lock.count >= MAX_FAILS) {
      throw new HttpException('Too many wrong PINs. Try again in a few minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const expected = String(this.config.get('DEVELOPER_PIN_SHA256') || DEFAULT_PIN_SHA256).toLowerCase();
    const given = crypto.createHash('sha256').update(String(pin ?? '')).digest('hex');
    const ok = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      const count = (lock && lock.until > Date.now() ? lock.count : 0) + 1;
      this.fails.set(user, { count, until: Date.now() + LOCK_MINUTES * 60_000 });
      AuditLogService.record('LOGIN_FAILED', user, 'Developer PIN refused (Log Policy window)');
      throw new HttpException('Wrong developer PIN.', HttpStatus.FORBIDDEN);
    }
    this.fails.delete(user);
    const exp = Date.now() + TOKEN_MINUTES * 60_000;
    return { token: this.sign(user, exp), expiresInSeconds: TOKEN_MINUTES * 60 };
  }

  view() {
    return {
      policy: getLogPolicy(),
      defaults: defaultLogPolicy(),
      saved: savedLogPolicy(),
      fields: POLICY_FIELDS,
      usage: this.retention.usage(),
      lastCleanup: this.retention.lastRun ?? null,
    };
  }

  update(patch: unknown, user: string) {
    let valid;
    try { valid = validatePolicyPatch(patch); } catch (e) {
      if (e instanceof PolicyValidationError) throw new HttpException(e.message, HttpStatus.BAD_REQUEST);
      throw e;
    }
    const before = getLogPolicy();
    const after = saveLogPolicy(valid);
    const changes = Object.keys(valid).filter((k) => (before as any)[k] !== (after as any)[k]).map((k) => `${k}: ${(before as any)[k]} -> ${(after as any)[k]}`);
    AuditLogService.record('CONFIG_CHANGED', user, `Log policy changed: ${changes.join(', ') || 'no change'}`);
    return this.view();
  }

  reset(user: string) {
    saveLogPolicy({}, true);
    AuditLogService.record('CONFIG_CHANGED', user, 'Log policy reset to defaults');
    return this.view();
  }

  async runCleanup(user: string) {
    AuditLogService.record('CONFIG_CHANGED', user, 'Log cleanup run from the Log Policy window');
    const result = await this.retention.enforceRetention();
    return { ...result, ...this.view() };
  }
}
