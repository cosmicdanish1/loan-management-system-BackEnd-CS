import { BadRequestException, ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { BackupService } from './backup.service';
import { runAsJob } from '../../../common/logging/job-context';

/**
 * The automatic (nightly) backup, controlled from Settings > Backups.
 *
 * It used to be a fixed cron at 02:00: it only ran when the backend happened to be up at that minute, so a PC that was
 * off at night simply missed the backup (five nights in a row once). Now a tick every minute asks one question: has the
 * latest scheduled time passed without an attempt? If so, the backup runs, however late, as soon as the backend is up.
 * A failed attempt is tried again after an hour, up to three times for that day.
 */
export interface BackupScheduleSettings { enabled: boolean; time: string; keepDays: number }

export interface BackupScheduleStatus extends BackupScheduleSettings {
  lastAttemptAt: string | null;
  lastStatus: 'success' | 'failed' | null;
  lastFile: string | null;
  lastError: string | null;
  nextRunAt: string | null;
  overdue: boolean;
  running: boolean;
}

export const DEFAULT_TIME = '02:00';
export const MIN_KEEP_DAYS = 7;
export const MAX_KEEP_DAYS = 365;
export const RETRY_MINUTES = 60;
export const MAX_ATTEMPTS_PER_SLOT = 3;

export const defaultSettings = (): BackupScheduleSettings => ({
  enabled: true,
  time: DEFAULT_TIME,
  keepDays: Math.min(MAX_KEEP_DAYS, Math.max(MIN_KEEP_DAYS, Number(process.env.BACKUP_RETENTION_DAYS) || 30)),
});

/** "HH:mm", 00:00 to 23:59. */
export function parseTime(s: unknown): { h: number; m: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59 ? { h, m: mi } : null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Checks what the person typed and returns the clean settings; throws a 400 that says what to fix. */
export function validateSettings(input: any, current: BackupScheduleSettings): BackupScheduleSettings {
  const next = { ...current };
  if (input?.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new BadRequestException('enabled must be true or false');
    next.enabled = input.enabled;
  }
  if (input?.time !== undefined) {
    const t = parseTime(input.time);
    if (!t) throw new BadRequestException('time must be a clock time like 02:00 (00:00 to 23:59)');
    next.time = `${pad(t.h)}:${pad(t.m)}`;
  }
  if (input?.keepDays !== undefined) {
    const k = Number(input.keepDays);
    if (!Number.isInteger(k) || k < MIN_KEEP_DAYS || k > MAX_KEEP_DAYS) {
      throw new BadRequestException(`keepDays must be a whole number from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}`);
    }
    next.keepDays = k;
  }
  return next;
}

const slotOn = (day: Date, time: string): Date => {
  const t = parseTime(time) ?? parseTime(DEFAULT_TIME)!;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), t.h, t.m, 0, 0);
};

/** The most recent scheduled moment that is not in the future: today's slot once it has passed, else yesterday's. */
export function latestSlot(now: Date, time: string): Date {
  const today = slotOn(now, time);
  if (today.getTime() <= now.getTime()) return today;
  return slotOn(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1), time);
}

/** The next scheduled moment after now. */
export function nextSlot(now: Date, time: string): Date {
  const today = slotOn(now, time);
  if (today.getTime() > now.getTime()) return today;
  return slotOn(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1), time);
}

/**
 * Should a backup start now? Yes when the latest scheduled moment has passed without any attempt (a missed night is caught
 * up as soon as the backend is running), or when the attempt of this slot failed, an hour has gone, and fewer than three
 * attempts were made.
 */
export function isDue(now: Date, time: string, lastAttemptAt: Date | null, lastStatus: string | null, attemptsInSlot: number): boolean {
  const slot = latestSlot(now, time);
  if (!lastAttemptAt || lastAttemptAt.getTime() < slot.getTime()) return true;
  return lastStatus === 'failed' && attemptsInSlot < MAX_ATTEMPTS_PER_SLOT && now.getTime() - lastAttemptAt.getTime() >= RETRY_MINUTES * 60_000;
}

@Injectable()
export class BackupScheduleService implements OnModuleInit {
  private readonly logger = new Logger(BackupScheduleService.name);
  private running = false;
  private attempts = { slot: 0, count: 0 };

  constructor(private readonly ds: DataSource, private readonly backups: BackupService) { }

  async onModuleInit() {
    try {
      await this.ds.query(`
        CREATE TABLE IF NOT EXISTS backup_schedule_settings (
          key varchar(40) PRIMARY KEY,
          value text NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now(),
          updated_by varchar(100)
        )`);
    } catch (e: any) {
      this.logger.warn(`Backup schedule table unavailable, using the defaults: ${e.message}`);
    }
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const rows = await this.ds.query('SELECT key, value FROM backup_schedule_settings');
      return Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
    } catch { return {}; }
  }

  private async write(key: string, value: string, by?: string | null) {
    await this.ds.query(
      `INSERT INTO backup_schedule_settings (key, value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, value, by ?? null],
    );
  }

  async getSettings(): Promise<BackupScheduleSettings> {
    const d = defaultSettings();
    const all = await this.readAll();
    return {
      enabled: all['auto.enabled'] === undefined ? d.enabled : all['auto.enabled'] === 'true',
      time: parseTime(all['auto.time']) ? all['auto.time']! : d.time,
      keepDays: Number.isInteger(Number(all['auto.keep_days'])) && Number(all['auto.keep_days']) >= MIN_KEEP_DAYS ? Number(all['auto.keep_days']) : d.keepDays,
    };
  }

  /** When the last automatic attempt was made: the recorded one, or else the newest automatic backup file already on disk. */
  private async lastAttempt(all: Record<string, string>): Promise<Date | null> {
    const recorded = all['last.attempt_at'] ? new Date(all['last.attempt_at']) : null;
    let newestFile: Date | null = null;
    try {
      const auto = (await this.backups.listBackups()).filter((b) => b.filename.startsWith('auto_'));
      if (auto.length) newestFile = new Date(Math.max(...auto.map((b) => new Date(b.createdAt).getTime())));
    } catch { /* the folder cannot be read: rely on what was recorded */ }
    const times = [recorded, newestFile].filter((d): d is Date => !!d && !isNaN(d.getTime()));
    return times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
  }

  async getStatus(now: Date = new Date()): Promise<BackupScheduleStatus> {
    const settings = await this.getSettings();
    const all = await this.readAll();
    const last = await this.lastAttempt(all);
    const lastStatus = all['last.status'] === 'success' || all['last.status'] === 'failed' ? (all['last.status'] as 'success' | 'failed') : null;
    return {
      ...settings,
      lastAttemptAt: last ? last.toISOString() : null,
      lastStatus,
      lastFile: all['last.file'] || null,
      lastError: lastStatus === 'failed' ? all['last.error'] || null : null,
      nextRunAt: settings.enabled ? nextSlot(now, settings.time).toISOString() : null,
      overdue: settings.enabled && isDue(now, settings.time, last, lastStatus, 0) && !this.running,
      running: this.running,
    };
  }

  async updateSettings(input: any, by?: string | null): Promise<BackupScheduleStatus> {
    // An empty body changed nothing but still reported success; say which settings can be sent.
    if (input?.enabled === undefined && input?.time === undefined && input?.keepDays === undefined) {
      throw new BadRequestException('Send at least one of: enabled, time (HH:mm), keepDays');
    }
    const next = validateSettings(input, await this.getSettings());
    await this.write('auto.enabled', String(next.enabled), by);
    await this.write('auto.time', next.time, by);
    await this.write('auto.keep_days', String(next.keepDays), by);
    this.logger.log(`Automatic backup settings: ${next.enabled ? 'ON' : 'OFF'}, at ${next.time}, keep ${next.keepDays} days (by ${by ?? 'unknown'})`);
    return this.getStatus();
  }

  /** Starts a backup now without waiting for it (it can take minutes); the status shows when it is done. */
  async runNow(by?: string | null): Promise<BackupScheduleStatus> {
    if (this.running) throw new ConflictException('A backup is already running');
    void this.run('manual', by).catch(() => undefined);
    return { ...(await this.getStatus()), running: true };
  }

  @Cron(CronExpression.EVERY_MINUTE)
  tick(now: Date = new Date()): Promise<boolean> {
    return runAsJob('backup-schedule', () => this.tickRun(now));
  }

  private async tickRun(now: Date): Promise<boolean> {
    if (this.running) return false;
    const settings = await this.getSettings();
    if (!settings.enabled) return false;
    const all = await this.readAll();
    const last = await this.lastAttempt(all);
    const slotKey = latestSlot(now, settings.time).getTime();
    if (this.attempts.slot !== slotKey) this.attempts = { slot: slotKey, count: 0 };
    const lastStatus = all['last.status'] ?? null;
    if (!isDue(now, settings.time, last, lastStatus, this.attempts.count)) return false;
    const late = last === null || now.getTime() - slotKey > 10 * 60_000;
    await this.run(late ? 'catch-up' : 'scheduled', null, settings.keepDays);
    this.attempts.count++;
    return true;
  }

  private async run(trigger: 'scheduled' | 'catch-up' | 'manual', by?: string | null, keepDays?: number): Promise<void> {
    this.running = true;
    const startedAt = Date.now();
    const keep = keepDays ?? (await this.getSettings()).keepDays;
    try {
      this.logger.log(`Automatic backup starting (${trigger})`);
      const r = await this.backups.runAutomaticBackup(keep);
      await this.write('last.attempt_at', new Date().toISOString(), by);
      await this.write('last.status', 'success', by);
      await this.write('last.file', r.filename, by);
      await this.write('last.error', '', by);
      await this.logRow(r.filename, r.path, r.size, 'success', Date.now() - startedAt, null);
    } catch (e: any) {
      const message = String(e?.message ?? e).slice(0, 500);
      this.logger.error(`Automatic backup failed (${trigger}): ${message}`);
      await this.write('last.attempt_at', new Date().toISOString(), by).catch(() => undefined);
      await this.write('last.status', 'failed', by).catch(() => undefined);
      await this.write('last.error', message, by).catch(() => undefined);
      await this.logRow('auto_failed', 'N/A', 0, 'failed', Date.now() - startedAt, message);
      if (trigger === 'manual') throw e;
    } finally {
      this.running = false;
    }
  }

  /** The Database Backup window and the alerts read backup_log: leave a row there for every automatic attempt. */
  private async logRow(file: string, filePath: string, size: number, status: string, durationMs: number, error: string | null) {
    try {
      await this.ds.query(
        `INSERT INTO backup_log (file_name, file_path, file_size, backup_type, status, duration_ms, error_message, created_at)
         SELECT $1::varchar, $2::varchar, $3::bigint, 'full', $4::varchar, $5::int, $6::text, now()
         WHERE NOT EXISTS (SELECT 1 FROM backup_log WHERE file_name = $1::varchar AND $4::varchar = 'success')`,
        [file, filePath, size, status, Math.round(durationMs), error],
      );
    } catch (e: any) {
      this.logger.warn(`Could not write the backup history row: ${e.message}`);
    }
  }
}
