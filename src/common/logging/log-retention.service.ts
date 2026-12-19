import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import * as fs from 'fs';
import * as path from 'path';
import { AlertBridge } from '../../modules/alerts/alert-bridge';
import { savedLogPolicy } from './log-policy';

interface LogFileInfo {
  path: string;
  size: number;
  mtimeMs: number;
  /** Only closed files are ever eligible for deletion: zipped rotations, backups of a client log, numbered winston
   *  rotations that are not the newest of their day (ES-1149), and earlier days' files nobody writes any more.
   *  The file winston is appending to right now is never touched. */
  deletable: boolean;
  /** What kind of log this is: the cap removes db-queries first and keeps audit and error for last. */
  kind: 'db-queries' | 'audit' | 'error' | 'other';
}

/** A file nobody has written to for this long is closed (the open file is written within seconds when busy). */
const CLOSED_AFTER_MS = 30 * 60 * 1000;

const kindOf = (name: string): LogFileInfo['kind'] =>
  name.startsWith('db-queries') ? 'db-queries' : name.startsWith('audit') ? 'audit' : name.startsWith('error') ? 'error' : 'other';

const DATE_IN_FILENAME = /(\d{4})-(\d{2})-(\d{2})/;

const localDateStamp = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Runs hourly, two jobs in one sweep:
 *
 * 1. Organize — every rotated .gz file (top-level: combined/error/audit/etc,
 *    and per-domain: services/auth-*.log.gz, services/loan-*.log.gz, ...)
 *    gets moved into logs/DD-MM-YYYY/ based on the date already in its
 *    filename, so one day's worth of every log type lives in one folder.
 *    Not event-driven off winston's rotate hook (that would mean wiring ~19
 *    separate transport instances) — a file just sits flat for at most an
 *    hour after rotating before this sweep files it away. Today's still-open
 *    .log file is never touched, only already-closed .gz files.
 *
 * 2. Retention — once a .gz file's age exceeds LOG_MAX_AGE_DAYS, delete it.
 *    That's the only deletion rule; a file always gets its full lifetime
 *    regardless of how large logs/ has grown overall. Empty day-folders left
 *    behind after their last file ages out get cleaned up too.
 */
@Injectable()
export class LogRetentionService {
  private readonly logger = new Logger('LogRetention');
  private readonly logDir: string;
  private maxAgeMs: number;
  private maxTotalBytes: number;
  private errorMaxAgeMs = 0;
  private base?: { maxAgeMs: number; maxTotalBytes: number; db: number; dbB: number; audit: number };
  /** ES-1170: when the last sweep ran and what it did, shown in the Log Policy window. */
  lastRun?: { at: string; movedCount: number; deletedCount: number; freedBytes: number };
  /** ES-1150: the SQL log is by far the biggest and the least useful after a few days: shorter life and its own budget. */
  private dbQueriesMaxAgeMs: number;
  private dbQueriesMaxBytes: number;
  /** Audit trail is kept longer than ordinary logs. */
  private auditMaxAgeMs: number;

  constructor(private readonly configService: ConfigService) {
    this.logDir = this.configService.get('LOG_FILE_PATH', './logs');
    const maxAgeDays = parseInt(this.configService.get('LOG_MAX_AGE_DAYS', '60'), 10);
    this.maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
    const maxTotalGb = Number(this.configService.get('LOG_MAX_TOTAL_GB', '5'));
    this.maxTotalBytes = (maxTotalGb > 0 ? maxTotalGb : 5) * 1024 ** 3;
    const dbDays = Number(this.configService.get('LOG_DB_QUERIES_MAX_AGE_DAYS', '3'));
    this.dbQueriesMaxAgeMs = (dbDays > 0 ? dbDays : 3) * 24 * 60 * 60 * 1000;
    const dbGb = Number(this.configService.get('LOG_DB_QUERIES_MAX_GB', '1'));
    this.dbQueriesMaxBytes = (dbGb > 0 ? dbGb : 1) * 1024 ** 3;
    const auditDays = Number(this.configService.get('LOG_AUDIT_MAX_AGE_DAYS', '365'));
    this.auditMaxAgeMs = Math.max(maxAgeDays, auditDays > 0 ? auditDays : 365) * 24 * 60 * 60 * 1000;
  }

  /** ES-1170: the numbers come from the saved log policy (Settings > Developer > Log Policy), re-read at every sweep. */
  private applyPolicy(): void {
    // a value saved in the window wins; anything not saved keeps the .env value read at start (or the default)
    this.base ??= { maxAgeMs: this.maxAgeMs, maxTotalBytes: this.maxTotalBytes, db: this.dbQueriesMaxAgeMs, dbB: this.dbQueriesMaxBytes, audit: this.auditMaxAgeMs };
    const p = savedLogPolicy();
    const DAY = 24 * 60 * 60 * 1000;
    const num = (v: unknown): number | undefined => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
    this.maxAgeMs = (num(p.ordinaryDays) ?? this.base.maxAgeMs / DAY) * DAY;
    this.errorMaxAgeMs = (num(p.errorDays) ?? this.base.maxAgeMs / DAY) * DAY;
    this.maxTotalBytes = (num(p.totalGb) ?? this.base.maxTotalBytes / 1024 ** 3) * 1024 ** 3;
    this.dbQueriesMaxAgeMs = (num(p.dbQueriesDays) ?? this.base.db / DAY) * DAY;
    this.dbQueriesMaxBytes = (num(p.dbQueriesGb) ?? this.base.dbB / 1024 ** 3) * 1024 ** 3;
    this.auditMaxAgeMs = Math.max(this.maxAgeMs, (num(p.auditDays) ?? this.base.audit / DAY) * DAY);
  }

  /** Disk use per kind of log, for the Log Policy window. */
  usage(): Array<{ kind: string; files: number; bytes: number }> {
    const groups = new Map<string, { files: number; bytes: number }>();
    for (const f of this.listLogFiles(this.logDir)) {
      const k = f.kind === 'other' ? (path.basename(path.dirname(f.path)) === 'clients' ? 'client' : 'ordinary') : f.kind;
      const g = groups.get(k) ?? { files: 0, bytes: 0 };
      g.files++; g.bytes += f.size; groups.set(k, g);
    }
    return [...groups.entries()].map(([kind, v]) => ({ kind, ...v }));
  }

  @Cron('7 * * * *') // hourly
  async enforceRetention(): Promise<{ movedCount: number; deletedCount: number; freedBytes: number }> {
    const result = await this.sweep();
    this.lastRun = { at: new Date().toISOString(), ...result };
    return result;
  }

  private async sweep(): Promise<{ movedCount: number; deletedCount: number; freedBytes: number }> {
    this.applyPolicy();
    const movedCount = this.organizeIntoDailyFolders();
    if (movedCount > 0) {
      this.logger.log(`Organized ${movedCount} rotated log file(s) into their DD-MM-YYYY folder.`);
    }

    const files = this.listLogFiles(this.logDir);
    if (files.length === 0) return { movedCount, deletedCount: 0, freedBytes: 0 };

    const now = Date.now();
    let deletedCount = 0;
    let freedBytes = 0;
    const touchedDirs = new Set<string>();

    for (const f of files) {
      const limit = f.kind === 'db-queries' ? Math.min(this.dbQueriesMaxAgeMs, this.maxAgeMs) : f.kind === 'audit' ? this.auditMaxAgeMs : f.kind === 'error' ? this.errorMaxAgeMs : this.maxAgeMs;
      if (f.deletable && now - f.mtimeMs > limit) {
        if (this.deleteFile(f)) {
          freedBytes += f.size;
          deletedCount++;
          touchedDirs.add(path.dirname(f.path));
        }
      }
    }

    // Total-size cap: age alone cannot protect the PC's disk (a busy day writes hundreds of MB), so once the whole
    // logs folder passes LOG_MAX_TOTAL_GB the oldest closed files go first, whatever their age.
    let survivors = files.filter((f) => fs.existsSync(f.path));
    let total = survivors.reduce((sum, f) => sum + f.size, 0);

    // The SQL log has its own, smaller budget so it can never push audit and error logs out (ES-1149 / ES-1150).
    let dbBytes = survivors.filter((f) => f.kind === 'db-queries').reduce((sum, f) => sum + f.size, 0);
    if (dbBytes > this.dbQueriesMaxBytes) {
      let dbDeleted = 0;
      for (const f of survivors.filter((x) => x.kind === 'db-queries' && x.deletable).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
        if (dbBytes <= this.dbQueriesMaxBytes) break;
        if (this.deleteFile(f)) {
          dbBytes -= f.size; total -= f.size; freedBytes += f.size; deletedCount++; dbDeleted++;
          touchedDirs.add(path.dirname(f.path));
        }
      }
      if (dbDeleted > 0) this.logger.warn(`SQL log passed ${(this.dbQueriesMaxBytes / 1024 ** 3).toFixed(1)}GB (LOG_DB_QUERIES_MAX_GB): deleted ${dbDeleted} oldest closed SQL log file(s).`);
      survivors = survivors.filter((f) => fs.existsSync(f.path));
    }

    const overLimit = total > this.maxTotalBytes;
    if (overLimit) {
      // Whole-folder cap: SQL log first, then ordinary logs, audit and error last; oldest first inside each group.
      const rank = (k: LogFileInfo['kind']) => (k === 'db-queries' ? 0 : k === 'other' ? 1 : 2);
      const oldestFirst = survivors.filter((f) => f.deletable).sort((a, b) => rank(a.kind) - rank(b.kind) || a.mtimeMs - b.mtimeMs);
      let capDeleted = 0;
      for (const f of oldestFirst) {
        if (total <= this.maxTotalBytes) break;
        if (this.deleteFile(f)) {
          total -= f.size;
          freedBytes += f.size;
          deletedCount++;
          capDeleted++;
          touchedDirs.add(path.dirname(f.path));
        }
      }
      this.logger.warn(
        `Log folder exceeded ${(this.maxTotalBytes / 1024 ** 3).toFixed(1)}GB (LOG_MAX_TOTAL_GB): deleted ${capDeleted} oldest closed log file(s); ` +
          `folder is now ~${(total / 1024 ** 2).toFixed(0)}MB.`,
      );
    }

    // A large age-based sweep is itself worth reporting, even when it brought the
    // folder back under the size cap. Keep the threshold high enough to avoid
    // turning ordinary hourly retention into chat noise.
    if (overLimit || deletedCount >= 20) {
      try {
        const left = survivors.filter((x) => fs.existsSync(x.path));
        const biggest = [...left].sort((a, b) => b.size - a.size).slice(0, 3)
          .map((x) => ({ name: path.relative(this.logDir, x.path).replace(/\\/g, '/'), mb: x.size / 1024 ** 2 }));
        AlertBridge.get()?.logFolderOver({
          limitGb: this.maxTotalBytes / 1024 ** 3, sizeMb: total / 1024 ** 2, deleted: deletedCount,
          freedMb: freedBytes / 1024 ** 2, biggest, openMb: left.filter((x) => !x.deletable).reduce((s, x) => s + x.size, 0) / 1024 ** 2,
        });
      } catch { /* alerting must never affect log clean-up */ }
    }

    for (const dir of touchedDirs) {
      this.removeIfEmpty(dir);
    }

    if (deletedCount > 0) {
      this.logger.log(
        `Retention sweep: deleted ${deletedCount} rotated log file(s) older than ${this.maxAgeMs / 86400000} days, ` +
          `freed ${(freedBytes / 1024 ** 2).toFixed(1)}MB.`,
      );
    }

    return { movedCount, deletedCount, freedBytes };
  }

  /** Moves any loose .gz sitting directly in logs/ or logs/services/ into
   *  logs/DD-MM-YYYY/, based on the YYYY-MM-DD winston already put in the
   *  filename. Returns how many files it moved. */
  private organizeIntoDailyFolders(): number {
    const sourceDirs = [this.logDir, path.join(this.logDir, 'services')];
    let moved = 0;

    for (const dir of sourceDirs) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.gz')) continue;

        const match = e.name.match(DATE_IN_FILENAME);
        if (!match) continue;
        const [, year, month, day] = match;

        const destDir = path.join(this.logDir, `${day}-${month}-${year}`);
        const src = path.join(dir, e.name);
        const dest = path.join(destDir, e.name);
        if (fs.existsSync(dest)) continue;

        // winston is still finishing the zip of a file this young: moving it now is what produced the ENOENT errors
        try {
          if (Date.now() - fs.statSync(src).mtimeMs < 2 * 60 * 1000) continue;
        } catch { continue; }

        try {
          fs.mkdirSync(destDir, { recursive: true });
          fs.renameSync(src, dest);
          moved++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // gone meanwhile (winston finished its own clean-up)
          this.logger.error(`Failed to move ${src} -> ${dest}: ${(err as Error).message}`);
        }
      }
    }

    return moved;
  }

  private listLogFiles(dir: string): LogFileInfo[] {
    const results: LogFileInfo[] = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return results;
    }
    const today = localDateStamp(new Date());
    const files: Array<{ name: string; full: string; size: number; mtimeMs: number }> = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        results.push(...this.listLogFiles(full));
        continue;
      }
      try {
        const stat = fs.statSync(full);
        files.push({ name: e.name, full, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* file disappeared between readdir and stat (e.g. mid-rotation), skip */
      }
    }
    // Highest rotation number of each day's file is the one winston may still be appending to.
    const highest = new Map<string, number>();
    for (const f of files) {
      const m = f.name.match(/^(.*\.log)\.(\d+)$/);
      if (m) highest.set(m[1], Math.max(highest.get(m[1]) ?? 0, Number(m[2])));
    }
    const names = new Set(files.map((f) => f.name));
    const now = Date.now();
    for (const f of files) {
      const closedClientBackup = path.basename(dir) === 'clients' && /\.log\.\d+$/.test(f.name);
      const quiet = now - f.mtimeMs > CLOSED_AFTER_MS;
      const numbered = f.name.match(/^(.*\.log)\.(\d+)$/);
      // ES-1149: a numbered raw rotation (name.log.7) that is not the newest of its day and has been quiet is closed.
      // The raw copy of a file that already has its .gz is a duplicate. An earlier day's plain .log is closed too.
      const closedRaw =
        quiet && !!numbered && path.basename(dir) !== 'clients' && (Number(numbered[2]) < (highest.get(numbered[1]) ?? 0) || names.has(f.name + '.gz'));
      const dated = f.name.match(DATE_IN_FILENAME);
      const closedOldDay = quiet && !!dated && /\.log(?:\.\d+)?$/.test(f.name) && path.basename(dir) !== 'clients' && `${dated[1]}-${dated[2]}-${dated[3]}` < today;
      results.push({
        path: f.full,
        size: f.size,
        mtimeMs: f.mtimeMs,
        kind: kindOf(f.name),
        deletable: f.name.endsWith('.gz') || closedClientBackup || closedRaw || closedOldDay,
      });
    }
    return results;
  }

  private deleteFile(f: LogFileInfo): boolean {
    try {
      fs.unlinkSync(f.path);
      return true;
    } catch (err) {
      this.logger.error(`Failed to delete ${f.path}: ${(err as Error).message}`);
      return false;
    }
  }

  private removeIfEmpty(dir: string): void {
    if (path.resolve(dir) === path.resolve(this.logDir)) return; // never remove logs/ itself
    try {
      if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      /* not empty, in use, or already gone — fine either way */
    }
  }
}
