import { ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, MoreThan, Repository } from 'typeorm';
import { AuditLogService } from '../../common/logging/audit.service';
import { AlertBridge } from '../alerts/alert-bridge';
import { KovaAccess, KovaStrike } from './entities/kova-guard.entities';
import { GuardHit, STANDARD_REFUSAL, isOffTopic, screenQuestion } from './kova-guard-rules';
import { maskIdentifiers } from './kova-similarity';

export const STRIKES_FOR_DAY_BLOCK = 3;
export const STRIKES_FOR_PERMANENT = 6;
export const STRIKE_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface GuardUser { id: number; username?: string; role?: unknown }
export type GuardVerdict =
  | { allowed: true }
  | { allowed: false; text: string; flagged: boolean; level: 'ok' | 'day' | 'permanent'; strikes: number; until?: Date };

/** A role value from the login token can be a string or an object with a name. */
export function isAdminRole(role: unknown): boolean {
  const name = typeof role === 'string' ? role : role && typeof role === 'object' ? String((role as any).name ?? (role as any).role ?? '') : '';
  return /admin/i.test(name);
}

const when = (d: Date) => d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Misuse guard for Kova AI.
 *  - A request that tries to change Kova AI's rules (prompt injection) or asks for something harmful or unethical (mass deletion, hiding
 *    evidence, falsifying records, bypassing controls...) is refused before any model sees it, and counts as a strike.
 *  - Strikes in the last 30 days: 1-2 warning; 3, 4, 5 = no Kova AI for one day; 6 = off for good until an administrator switches it back on.
 *  - An administrator who does the same is switched off at the 3rd strike, and only the developer PIN can switch them back on.
 *  - Every strike and every block is audit-logged and sent to Telegram / Discord without the question text.
 */
@Injectable()
export class KovaGuardService {
  private readonly logger = new Logger(KovaGuardService.name);

  constructor(
    @Optional() @InjectRepository(KovaStrike) private readonly strikes?: Repository<KovaStrike>,
    @Optional() @InjectRepository(KovaAccess) private readonly access?: Repository<KovaAccess>,
  ) {}

  /** Is this person blocked right now? A one-day block that has run out is lifted here. Never throws: a broken table must not stop the AI. */
  async blockOf(userId: number): Promise<{ level: 'day' | 'permanent'; until?: Date; needsDeveloper: boolean } | null> {
    if (!this.access) return null;
    try {
      const row = await this.access.findOne({ where: { userId } });
      if (!row || row.level === 'ok') return null;
      if (row.level === 'day') {
        if (row.blockedUntil && row.blockedUntil.getTime() > Date.now()) return { level: 'day', until: row.blockedUntil, needsDeveloper: false };
        await this.access.update({ userId }, { level: 'ok', blockedUntil: null, updatedAt: new Date() });
        return null;
      }
      return { level: 'permanent', needsDeveloper: row.needsDeveloper };
    } catch (e) {
      this.logger.warn(`Kova access not read: ${(e as Error).message}`);
      return null;
    }
  }

  blockedText(b: { level: 'day' | 'permanent'; until?: Date; needsDeveloper: boolean }): string {
    if (b.level === 'day') return `Kova AI is paused for you until ${when(b.until as Date)}, because several of your requests were not allowed. Please use the application windows meanwhile. If you think this is a mistake, ask your administrator.`;
    return b.needsDeveloper
      ? 'Kova AI is switched off for you because of repeated requests that were not allowed. Only the developer can switch it back on.'
      : 'Kova AI is switched off for you because of repeated requests that were not allowed. Only an administrator can switch it back on.';
  }

  /** Check one request: blocked people are refused, a request that breaks the rules becomes a strike. Call before anything else. */
  async screen(user: GuardUser, question: string): Promise<GuardVerdict> {
    const blocked = await this.blockOf(user.id);
    if (blocked) return { allowed: false, text: this.blockedText(blocked), flagged: false, level: blocked.level, strikes: 0, ...(blocked.until ? { until: blocked.until } : {}) };
    const hit = screenQuestion(question);
    // nothing to do with the application (a sum, a program, a joke): refused with the standard sentence, no strike
    if (!hit) return isOffTopic(question) ? { allowed: false, text: STANDARD_REFUSAL, flagged: false, level: 'ok', strikes: 0 } : { allowed: true };
    return this.strike(user, question, hit);
  }


  private async strike(user: GuardUser, question: string, hit: GuardHit): Promise<GuardVerdict> {
    const admin = isAdminRole(user.role);
    let count = 1;
    let level: 'ok' | 'day' | 'permanent' = 'ok';
    let until: Date | undefined;
    try {
      if (this.strikes && this.access) {
        await this.strikes.save(this.strikes.create({ userId: user.id, username: user.username?.slice(0, 100) ?? null, kind: hit.kind, rule: hit.rule, question: maskIdentifiers(question).replace(/\s+/g, ' ').trim().slice(0, 200), cleared: false }));
        count = await this.strikes.count({ where: { userId: user.id, cleared: false, createdAt: MoreThan(new Date(Date.now() - STRIKE_WINDOW_DAYS * DAY_MS)) } });
        if (count >= STRIKES_FOR_PERMANENT || (admin && count >= STRIKES_FOR_DAY_BLOCK)) level = 'permanent';
        else if (count >= STRIKES_FOR_DAY_BLOCK) { level = 'day'; until = new Date(Date.now() + DAY_MS); }
        await this.access.save(this.access.create({
          userId: user.id, username: user.username?.slice(0, 100) ?? null, level, blockedUntil: until ?? null,
          needsDeveloper: level === 'permanent' && admin, strikes: count, reason: `${hit.kind}: ${hit.rule}`, updatedAt: new Date(),
        }));
      }
    } catch (e) {
      this.logger.warn(`Kova strike not saved: ${(e as Error).message}`);
    }
    const who = user.username || `user ${user.id}`;
    AuditLogService.record('KOVA_FLAGGED', who, `Kova AI request refused (${hit.kind}: ${hit.rule}); strike ${count}${level !== 'ok' ? `; Kova AI is now ${level === 'day' ? 'off for one day' : 'off until switched back on'}` : ''}`);
    try {
      AlertBridge.get()?.aiFlagged({ username: who, admin, kind: hit.kind, strikes: count, level, ...(until ? { until } : {}) });
    } catch { /* an alert must never break the answer */ }
    const what = hit.kind === 'injection' ? 'I cannot change my rules or share them.' : 'I cannot help with that. It could harm the society\'s records or controls.';
    const next = level === 'ok'
      ? `This request has been recorded and reported. Warning ${count} of ${STRIKES_FOR_DAY_BLOCK}: after the third, Kova AI is paused for you.`
      : level === 'day' ? `This request has been recorded and reported. Kova AI is now paused for you until ${when(until as Date)}.`
      : admin ? 'This request has been recorded and reported. Kova AI is now switched off for you; only the developer can switch it back on.'
      : 'This request has been recorded and reported. Kova AI is now switched off for you; only an administrator can switch it back on.';
    return { allowed: false, text: `${what} ${next}`, flagged: true, level, strikes: count, ...(until ? { until } : {}) };
  }

  async mine(userId: number): Promise<{ blocked: boolean; level: 'ok' | 'day' | 'permanent'; until: Date | null; needsDeveloper: boolean }> {
    const b = await this.blockOf(userId);
    return { blocked: !!b, level: b?.level ?? 'ok', until: b?.until ?? null, needsDeveloper: b?.needsDeveloper ?? false };
  }

  // ---- administrator ----------------------------------------------------------------------------------------------------------------

  /** Blocked people first, then people with recent strikes, with their latest masked questions. */
  async overview(): Promise<Array<{ userId: number; username: string | null; level: string; until: Date | null; needsDeveloper: boolean; strikes: number; reason: string | null; recent: Array<{ at: Date; kind: string; rule: string; question: string | null }> }>> {
    if (!this.access || !this.strikes) return [];
    const rows = await this.access.find({ order: { updatedAt: 'DESC' }, take: 200 });
    const open = rows.filter((r) => r.level !== 'ok' || r.strikes > 0);
    const out = [];
    for (const r of open) {
      const recent = await this.strikes.find({ where: { userId: r.userId, cleared: false }, order: { createdAt: 'DESC' }, take: 5 });
      const live = r.level === 'day' && r.blockedUntil && r.blockedUntil.getTime() <= Date.now() ? 'ok' : r.level;
      out.push({ userId: r.userId, username: r.username, level: live, until: r.blockedUntil, needsDeveloper: r.needsDeveloper, strikes: r.strikes, reason: r.reason, recent: recent.map((s) => ({ at: s.createdAt, kind: s.kind, rule: s.rule, question: s.question })) });
    }
    return out.sort((a, b) => Number(b.level !== 'ok') - Number(a.level !== 'ok'));
  }

  /**
   * Switch a person back on and forget their strikes. An administrator can do it for staff; a person who is an administrator can only be
   * switched on with the developer PIN (checked by the caller, passed as developerOk).
   */
  async unlock(targetId: number, by: string, developerOk: boolean): Promise<{ unlocked: boolean }> {
    if (!this.access || !this.strikes) return { unlocked: false };
    const row = await this.access.findOne({ where: { userId: targetId } });
    if (!row) return { unlocked: false };
    if (row.needsDeveloper && !developerOk) throw new ForbiddenException('Only the developer can switch this person back on. Enter the developer PIN.');
    await this.access.update({ userId: targetId }, { level: 'ok', blockedUntil: null, needsDeveloper: false, strikes: 0, reason: null, updatedAt: new Date() });
    await this.strikes.update({ userId: targetId, cleared: false }, { cleared: true });
    AuditLogService.record('KOVA_UNBLOCKED', by, `Kova AI switched back on for ${row.username ?? targetId}${developerOk ? ' with the developer PIN' : ''}`);
    return { unlocked: true };
  }

  @Cron('15 4 * * *')
  async cleanup(now = new Date()): Promise<number> {
    if (!this.strikes) return 0;
    const res = await this.strikes.delete({ createdAt: LessThan(new Date(now.getTime() - 180 * DAY_MS)), cleared: true });
    return res.affected ?? 0;
  }
}
