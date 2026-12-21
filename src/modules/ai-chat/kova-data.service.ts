import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { KovaConversation } from './entities/kova-conversation.entity';
import { KovaAudit } from './entities/kova-audit.entity';
import { KovaChat } from './entities/kova-chat.entity';
import { KovaToolRegistry } from './tools/kova-tool-registry.service';
import { KovaAuditEntry } from './tools/kova-tool.types';
import { KovaAgentReply } from './tools/kova-agent.service';
import { setKeepKovaConversationsInBackup } from '../shared/utils/backup-excludes';

/** How long chats are kept unless an administrator changes it (Settings > AI Assistant > Data and history). */
export const KOVA_HISTORY_DAYS = 3;
export const KOVA_HISTORY_MIN_DAYS = 1;
export const KOVA_HISTORY_MAX_DAYS = 365;
export const KOVA_HISTORY_SETTING = 'kova_history_days';
export const KOVA_AUDIT_DAYS = 730;
export const KOVA_BACKUP_SETTING = 'kova_backup_conversations';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Marks where the guides an answer came from start inside a saved note, so the Source line survives a reload. */
export const KOVA_SOURCE_MARK = '\n\n⟦sources⟧';

/** The saved note of a written answer: its text, then (when known) the guides it came from. An empty list means no guide was found. */
export function withSources(rawAnswer: string, sources?: Array<{ title: string; heading?: string }>): string {
  const answer = rawAnswer.split('⟦sources⟧').join(''); // an answer can never fake the marker
  if (!Array.isArray(sources)) return answer.slice(0, 2000);
  const tail = KOVA_SOURCE_MARK + sources.slice(0, 5).map((s) => `${String(s.title).slice(0, 80)}${s.heading ? ` › ${String(s.heading).slice(0, 80)}` : ''}`).join(' ; ');
  return answer.slice(0, Math.max(0, 2000 - tail.length)) + tail;
}

/** One-line note kept for an answer. Never rows: no member data is stored in the history. */
export function replyNote(reply: KovaAgentReply): { kind: string; tool: string | null; status: string | null; text: string | null; rows: number } {
  if (reply.kind === 'message') return { kind: 'message', tool: null, status: null, text: reply.text.slice(0, 2000), rows: 0 };
  const r = reply.result;
  if (r.status === 'ok') return { kind: 'result', tool: r.tool, status: 'ok', text: `${r.title} - ${r.totalRows} row(s)${r.truncated ? ', cut at the row limit' : ''}`, rows: r.totalRows };
  if (r.status === 'needs_input') return { kind: 'result', tool: r.tool, status: 'needs_input', text: r.missing.map((m) => m.question).join(' '), rows: 0 };
  return { kind: 'result', tool: r.tool, status: r.status, text: r.message, rows: 0 };
}

/**
 * Kova AI data (ES-1198): conversation history (3 days by default, the administrator can change it; owner only), audit log (2 years, no question text), the daily
 * clean-up and the switch that decides whether conversations are included in database backups (off by default).
 */
@Injectable()
export class KovaDataService implements OnModuleInit {
  private readonly logger = new Logger(KovaDataService.name);

  constructor(
    @InjectRepository(KovaConversation) private readonly conv: Repository<KovaConversation>,
    @InjectRepository(KovaAudit) private readonly audit: Repository<KovaAudit>,
    @InjectRepository(KovaChat) private readonly chats: Repository<KovaChat>,
    private readonly registry: KovaToolRegistry,
  ) {}

  async onModuleInit(): Promise<void> {
    this.registry.onAudit((e) => { void this.writeAudit(e); });
    try { setKeepKovaConversationsInBackup(await this.backupSwitch()); } catch (e) { this.logger.warn(`Could not read the backup switch: ${(e as Error).message}`); }
    // a computer that is switched off at 03:30 would never clean up, so one clean-up also runs shortly after every start
    if (process.env.JEST_WORKER_ID) return;
    const t = setTimeout(() => { void this.cleanup().catch((e) => this.logger.warn(`Kova clean-up failed: ${(e as Error).message}`)); }, 60_000);
    t.unref?.();
  }

  /** The audit must never break an answer: a failed write is logged and dropped. */
  private async writeAudit(e: KovaAuditEntry): Promise<void> {
    try {
      await this.audit.insert({
        at: new Date(e.at), userId: e.userId, username: e.username ?? null, tool: e.tool, args: e.args ?? {},
        status: e.status, rowCount: e.rowCount, durationMs: e.durationMs, message: e.message ?? null,
      });
    } catch (err) { this.logger.warn(`Kova audit write failed: ${(err as Error).message}`); }
  }

  /** A download is a second look at the data, so it is audited like a tool call. */
  async logExport(userId: number, username: string | undefined, tool: string, format: string, rows: number): Promise<void> {
    await this.writeAudit({ at: new Date().toISOString(), userId, username, tool: `export_${format}`, args: { of: tool }, status: 'ok', rowCount: rows, durationMs: 0 } as KovaAuditEntry);
  }

  /** The chat a new question goes into: the given one when it is the caller's own, else a new chat titled by the question. */
  private async chatFor(userId: number, question: string, chatId?: string | null): Promise<string> {
    if (chatId && /^[0-9a-f-]{36}$/i.test(chatId)) {
      const own = await this.chats.findOne({ where: { id: chatId, userId } });
      if (own) { await this.chats.update({ id: chatId }, { updatedAt: new Date() }); return chatId; }
    }
    const title = question.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
    const made = await this.chats.save(this.chats.create({ userId, title }));
    return made.id;
  }

  /** Saves one question and a one-line note about the answer into a chat. Returns the chat id (null when saving failed). */
  async record(userId: number, question: string, reply: KovaAgentReply, chatId?: string | null): Promise<string | null> {
    const n = replyNote(reply);
    try {
      const id = await this.chatFor(userId, question, chatId);
      await this.conv.insert({ userId, chatId: id, question: question.slice(0, 500), replyKind: n.kind, tool: n.tool, status: n.status, replyText: n.text, rowCount: n.rows });
      return id;
    } catch (err) { this.logger.warn(`Kova history write failed: ${(err as Error).message}`); return null; }
  }

  /** A help answer (from the guides) saved into the chat; only a short note, like every other answer. */
  async recordHelp(userId: number, question: string, answer: string, chatId?: string | null, sources?: Array<{ title: string; heading?: string }>): Promise<string | null> {
    return this.record(userId, question, { kind: 'message', text: withSources(answer, sources) }, chatId);
  }

  async listChats(userId: number, limit = 200): Promise<KovaChat[]> {
    return this.chats.find({ where: { userId }, order: { updatedAt: 'DESC' }, take: Math.min(Math.max(Number(limit) || 200, 1), 500) });
  }

  /** The questions and notes of one of the caller's own chats, oldest first. */
  async chatMessages(userId: number, chatId: string): Promise<KovaConversation[] | null> {
    if (!/^[0-9a-f-]{36}$/i.test(chatId)) return null;
    const own = await this.chats.findOne({ where: { id: chatId, userId } });
    if (!own) return null;
    return this.conv.find({ where: { userId, chatId }, order: { createdAt: 'ASC' }, take: 500 });
  }

  async renameChat(userId: number, chatId: string, title: string): Promise<boolean> {
    const clean = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!clean || !/^[0-9a-f-]{36}$/i.test(chatId)) return false;
    const res = await this.chats.update({ id: chatId, userId }, { title: clean });
    return (res.affected ?? 0) > 0;
  }

  async deleteChat(userId: number, chatId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(chatId)) return false;
    const res = await this.chats.delete({ id: chatId, userId });
    if (!(res.affected ?? 0)) return false;
    await this.conv.delete({ userId, chatId });
    return true;
  }

  /** The caller's own history, newest first. Only the owner can ever read it. */
  async history(userId: number, limit = 100): Promise<KovaConversation[]> {
    return this.conv.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(Number(limit) || 100, 1), 500),
    });
  }

  async deleteMine(userId: number, id?: string): Promise<number> {
    if (id !== undefined && !/^\d{1,18}$/.test(id)) return 0;
    const res = await this.conv.delete(id === undefined ? { userId } : { userId, id });
    if (id === undefined) await this.chats.delete({ userId });
    return res.affected ?? 0;
  }

  /** Administrator view: who used which tool. No question text, no rows. */
  async auditList(limit = 200, userId?: number): Promise<KovaAudit[]> {
    return this.audit.find({
      where: userId ? { userId } : {},
      order: { at: 'DESC' },
      take: Math.min(Math.max(Number(limit) || 200, 1), 1000),
    });
  }

  async backupSwitch(): Promise<boolean> {
    const rows = await this.conv.query(`SELECT value FROM system_settings WHERE key = $1`, [KOVA_BACKUP_SETTING]);
    return String(rows?.[0]?.value ?? '').toLowerCase() === 'true';
  }

  async setBackupSwitch(on: boolean): Promise<boolean> {
    await this.conv.query(
      `INSERT INTO system_settings ("key", "value") VALUES ($1, $2)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
      [KOVA_BACKUP_SETTING, on ? 'true' : 'false'],
    );
    setKeepKovaConversationsInBackup(on);
    return on;
  }

  /** Days chats are kept: the administrator's setting, else 3. Always a whole number from 1 to 365. */
  async historyDays(): Promise<number> {
    try {
      const rows = await this.conv.query(`SELECT value FROM system_settings WHERE key = $1`, [KOVA_HISTORY_SETTING]);
      const n = Number(rows?.[0]?.value);
      if (Number.isInteger(n) && n >= KOVA_HISTORY_MIN_DAYS && n <= KOVA_HISTORY_MAX_DAYS) return n;
    } catch (e) { this.logger.warn(`Could not read the history days: ${(e as Error).message}`); }
    return KOVA_HISTORY_DAYS;
  }

  /** Saves the days chats are kept and removes what is already older (a shorter time takes effect at once). Null when not 1-365. */
  async setHistoryDays(days: number): Promise<number | null> {
    if (!Number.isInteger(days) || days < KOVA_HISTORY_MIN_DAYS || days > KOVA_HISTORY_MAX_DAYS) return null;
    await this.conv.query(
      `INSERT INTO system_settings ("key", "value") VALUES ($1, $2)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
      [KOVA_HISTORY_SETTING, String(days)],
    );
    await this.cleanup();
    return days;
  }

  async counts(): Promise<{ conversations: number; audit: number; historyDays: number; auditDays: number; backupConversations: boolean }> {
    const [conversations, audit, backupConversations, historyDays] = await Promise.all([this.conv.count(), this.audit.count(), this.backupSwitch(), this.historyDays()]);
    return { conversations, audit, historyDays, auditDays: KOVA_AUDIT_DAYS, backupConversations };
  }

  @Cron('30 * * * *')
  async cleanup(now = new Date()): Promise<{ conversations: number; audit: number }> {
    const cutoff = new Date(now.getTime() - (await this.historyDays()) * DAY_MS);
    const c = await this.conv.delete({ createdAt: LessThan(cutoff) });
    await this.chats.delete({ updatedAt: LessThan(cutoff) });
    const a = await this.audit.delete({ at: LessThan(new Date(now.getTime() - KOVA_AUDIT_DAYS * DAY_MS)) });
    return { conversations: c.affected ?? 0, audit: a.affected ?? 0 };
  }
}
