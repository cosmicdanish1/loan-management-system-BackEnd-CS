import {
  Injectable,
  BadRequestException,
  HttpException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as zlib from 'zlib';
import { Writable } from 'stream';
import { LOG_TABLES_DUMP_ARG, kovaConversationsDumpArg } from '../../shared/utils/backup-excludes';
import { writeRestorableCopy } from '../../shared/utils/restore-filter';
import { AuditLogService } from '../../../common/logging/audit.service';
import { logCaught } from '../../../common/logging/log-caught';
import { compressionOn, fileIsGzip, gunzipFile, gzipFile, gzipHead, gzipIsWhole, looksGzip, pipe } from '../../shared/utils/backup-compress';

const execAsync = promisify(exec);

export interface BackupResult {
  filename: string;
  path: string;
  size: number;
  checksum: string;
  createdAt: Date;
  /** how long pg_dump + checksum took (ES-35) */
  durationMs?: number;
}

export interface BackupInfo {
  filename: string;
  path: string;
  size: number;
  checksum: string;
  createdAt: Date;
  isValid: boolean;
}

export interface RestoreResult {
  success: boolean;
  message: string;
  restoredAt: Date;
}

@Injectable()
export class BackupService {
  private readonly logger = new Logger(BackupService.name);
  private readonly backupDir: string;
  private readonly dbConfig: any;

  constructor(private configService: ConfigService) {
    // ES-1121: BACKUP_PATH is the setting the .env and the other backup module use; BACKUP_DIR stays as an older name
    this.backupDir = this.configService.get('BACKUP_PATH') || this.configService.get('BACKUP_DIR') || './backups';
    this.dbConfig = {
      host: this.configService.get('DB_HOST'),
      port: this.configService.get('DB_PORT'),
      username: this.configService.get('DB_USERNAME'),
      password: this.configService.get('DB_PASSWORD'),
      database: this.configService.get('DB_DATABASE'),
    };

    // Ensure backup directory exists
    this.ensureBackupDirectory();
  }

  /** Backup files are plain "something.sql" names inside the backup folder: no folders, no "..", no odd characters (ES-426). */
  private static readonly SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.sql(\.gz|\.safe)?$/;

  private resolveBackupFile(filename: string): string {
    if (typeof filename !== 'string' || !BackupService.SAFE_FILE.test(filename) || filename.includes('..')) {
      throw new BadRequestException('Invalid backup file name');
    }
    const dir = path.resolve(this.backupDir);
    const full = path.resolve(dir, filename);
    if (path.dirname(full) !== dir) throw new BadRequestException('Invalid backup file name');
    return full;
  }

  /** Verifies a backup by its file name (used by the verify endpoint; the name is checked like every other). */
  async verifyBackupByName(filename: string, deep = false): Promise<boolean> {
    const file = this.resolveBackupFile(filename);
    // ES-1140: a file name that is not there is the caller's mistake (404), not a corrupted backup and not an ERROR line
    if (!fs.existsSync(file)) throw new NotFoundException(`Backup file ${filename} not found`);
    return this.verifyBackupIntegrity(file, deep);
  }

  async createDatabaseBackup(backupName?: string): Promise<BackupResult> {
    // The name becomes part of the file name AND of the pg_dump command line, so it is restricted to safe characters (ES-426)
    if (backupName !== undefined && backupName !== null && !/^[A-Za-z0-9_-]{1,60}$/.test(String(backupName))) {
      throw new BadRequestException('Backup name may contain only letters, digits, - and _ (up to 60 characters)');
    }
    const startedAt = Date.now();
    let partialFiles: string[] = [];
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = backupName
        ? `${backupName}_${timestamp}.sql`
        : `backup_${timestamp}.sql`;
      const plainPath = path.join(this.backupDir, filename);
      const compress = compressionOn();
      const finalName = compress ? `${filename}.gz` : filename;
      const backupPath = path.join(this.backupDir, finalName);
      partialFiles = [plainPath, backupPath];

      this.logger.log(`Creating database backup: ${finalName}`);

      // Create pg_dump command
      const dumpCommand = this.buildPgDumpCommand(plainPath);

      // Execute backup
      await execAsync(dumpCommand, {
        env: { ...process.env, PGPASSWORD: this.dbConfig.password }
      });

      // An empty dump is a failed backup (a gzip of nothing is not empty, so look before compressing)
      if ((await fs.promises.stat(plainPath)).size === 0) {
        await fs.promises.unlink(plainPath).catch(() => undefined);
        throw new Error('pg_dump produced an empty file');
      }

      // A dump is text: gzip it (about 5 to 10 times smaller), then drop the plain file
      if (compress) {
        try {
          await gzipFile(plainPath, backupPath);
        } catch (e) {
          await fs.promises.unlink(backupPath).catch(() => undefined);
          throw e;
        } finally {
          await fs.promises.unlink(plainPath).catch(() => undefined);
        }
      }

      // Verify backup file exists and get stats
      const stats = await fs.promises.stat(backupPath);
      if (stats.size === 0) throw new Error('pg_dump produced an empty file');

      // Calculate checksum
      const checksum = await this.calculateFileChecksum(backupPath);

      const result: BackupResult = {
        filename: finalName,
        path: backupPath,
        size: stats.size,
        checksum,
        createdAt: new Date(),
        durationMs: Date.now() - startedAt,
      };

      // Save backup metadata
      await this.saveBackupMetadata(result);

      this.logger.log(`Database backup created successfully: ${finalName} (${stats.size} bytes)`);
      AuditLogService.record('BACKUP_TAKEN', 'system', `Backup ${finalName} created (${stats.size} bytes)`);
      return result;
    } catch (error) {
      // ES-1140: a failed dump leaves no half file on the disk
      for (const f of partialFiles) await fs.promises.unlink(f).catch(() => undefined);
      // the log gets the first lines of the reason, not the whole pg_dump stderr (it was 89 KB a line); the client gets a safe text
      this.logger.error(`Database backup failed: ${BackupService.shortReason(error)}`);
      AuditLogService.record('BACKUP_FAILED', 'system', `Backup failed: ${BackupService.shortReason(error)}`);
      throw new InternalServerErrorException('The backup failed. The reason is in the server log.');
    }
  }

  /** First line of an error, at most 300 characters, with the command line left out (it holds the database settings). */
  static shortReason(error: any): string {
    const text = String(error?.stderr || error?.message || error || '').split('\n').find((l) => l.trim() && !/^Command failed/i.test(l.trim())) || String(error?.message || error || '');
    return text.replace(/PGPASSWORD=\S+/g, 'PGPASSWORD=***').slice(0, 300);
  }

  /** ES-1015: one restore at a time (two parallel psql --single-transaction runs would fight over the same database). */
  private static restoreRunning = false;

  async restoreDatabase(backupFilename: string): Promise<RestoreResult> {
    if (BackupService.restoreRunning) throw new BadRequestException('Another restore is already running. Wait for it to finish.');
    BackupService.restoreRunning = true;
    try {
      return await this.restoreDatabaseUnlocked(backupFilename);
    } finally {
      BackupService.restoreRunning = false;
    }
  }

  private async restoreDatabaseUnlocked(backupFilename: string): Promise<RestoreResult> {
    try {
      const backupPath = this.resolveBackupFile(backupFilename);

      // Verify backup file exists
      if (!fs.existsSync(backupPath)) {
        throw new NotFoundException('Backup file not found');
      }

      // Verify backup integrity: a restore replaces the database, so it uses the full proof (checksum), not the quick check
      const isValid = await this.verifyBackupIntegrity(backupPath, true);
      if (!isValid) {
        throw new BadRequestException('Backup file is corrupted or invalid');
      }

      // A dump made without --clean only ADDS rows: restored over a database that already has data it doubles every
      // table (ES-374). Such a backup may only be restored into an empty database.
      // (.sql.safe files are encrypted and always written by the Backup screen with --clean, so they are not scanned.)
      if (!backupFilename.endsWith('.safe') && !(await this.isCleanDump(backupPath)) && (await this.databaseHasData())) {
        throw new BadRequestException(
          'This backup was made without the "clean" option and the database already has data: restoring it would duplicate every record. Make a new backup (it replaces tables when restored) or restore into an empty database.',
        );
      }

      this.logger.log(`Restoring database from backup: ${backupFilename}`);

      // ES-375: take a safety dump of the CURRENT database first, so a failed or wrong restore can be undone.
      // If the safety dump cannot be made, nothing is restored.
      const safetyName = `pre_restore_${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
      await execAsync(this.buildPgDumpCommand(path.join(this.backupDir, safetyName)), {
        env: { ...process.env, PGPASSWORD: this.dbConfig.password },
        maxBuffer: 64 * 1024 * 1024,
      });
      this.logger.log(`Safety backup of the current database written: ${safetyName}`);

      // ES-375: backups from the Database BackUp screen are encrypted (.sql.safe, AES-256-CBC, IV in the first
      // 16 bytes). Decrypt to a temporary plain file, restore from it, and always delete it afterwards.
      let restoreFrom = backupPath;
      let tempPlain: string | null = null;
      let tempUnzipped: string | null = null;
      if (backupFilename.endsWith('.safe')) {
        tempPlain = path.join(os.tmpdir(), `restore_${Date.now()}.sql`);
        await this.decryptBackupFile(backupPath, tempPlain);
        restoreFrom = tempPlain;
      }
      // compressed backups (a .sql.gz, or a .safe that holds a gzip stream) are unpacked to a temporary plain file for psql
      if (await fileIsGzip(restoreFrom).catch(() => false)) {
        tempUnzipped = path.join(os.tmpdir(), `restore_${Date.now()}_plain.sql`);
        try { await gunzipFile(restoreFrom, tempUnzipped); } catch (e) {
          await fs.promises.unlink(tempUnzipped).catch(() => undefined);
          if (tempPlain) await fs.promises.unlink(tempPlain).catch(() => undefined);
          throw new BadRequestException('Cannot unpack this backup (damaged file): ' + (e as Error).message);
        }
        restoreFrom = tempUnzipped;
      }

      let tempFiltered: string | null = null;
      try {
        // ES-1032: leave out the lines that drop a constraint a service_log partition inherits (PostgreSQL refuses them,
        // and they made every restore of this app's own backup fail). The original backup file is not changed.
        tempFiltered = path.join(os.tmpdir(), `restore_${Date.now()}_filtered.sql`);
        const left = await writeRestorableCopy(restoreFrom, tempFiltered);
        if (left > 0) this.logger.log(`Restore: ${left} inherited-constraint DROP line(s) left out of the dump (ES-1032)`);
        restoreFrom = tempFiltered;

        // Create restore command
        const restoreCommand = this.buildPsqlCommand(restoreFrom);

        // Execute restore
        await execAsync(restoreCommand, {
          env: { ...process.env, PGPASSWORD: this.dbConfig.password },
          maxBuffer: 64 * 1024 * 1024,
        });
      } finally {
        if (tempFiltered) await fs.promises.unlink(tempFiltered).catch(() => undefined);
        if (tempPlain) await fs.promises.unlink(tempPlain).catch(() => undefined);
        if (tempUnzipped) await fs.promises.unlink(tempUnzipped).catch(() => undefined);
      }

      const result: RestoreResult = {
        success: true,
        message: 'Database restored successfully',
        restoredAt: new Date(),
      };

      this.logger.log(`Database restored successfully from: ${backupFilename}`);
      AuditLogService.record('BACKUP_RESTORED', 'system', `Database restored from ${backupFilename}`);
      return result;
    } catch (error) {
      this.logger.error('Database restore failed:', error);
      // ES-376: a refused file name (400), a missing file (404) or a damaged backup (400) are answers for the caller, not
      // "201 created" with success:false hidden inside; only a failure while restoring is reported as a result.
      if (error instanceof HttpException) throw error;
      return {
        success: false,
        message: `Restore failed: ${error.message}`,
        restoredAt: new Date(),
      };
    }
  }

  async listBackups(): Promise<BackupInfo[]> {
    try {
      const files = await fs.promises.readdir(this.backupDir);
      const backupFiles = files.filter(file => file.endsWith('.sql') || file.endsWith('.sql.gz') || file.endsWith('.sql.safe'));

      const backups: BackupInfo[] = [];

      for (const filename of backupFiles) {
        const filePath = path.join(this.backupDir, filename);
        const stats = await fs.promises.stat(filePath);

        // Try to load metadata
        const metadata = await this.loadBackupMetadata(filename);

        // ES-263/ES-304: the list used to read and hash every backup file (tens of GB) on every call, so it never
        // answered in time. The list now only checks that the file exists and is not empty; the full checksum
        // comparison stays on the explicit Verify action (verifyBackupByName).
        const isValid = stats.size > 0;

        backups.push({
          filename,
          path: filePath,
          size: stats.size,
          checksum: metadata?.checksum || 'unknown',
          createdAt: metadata?.createdAt || stats.birthtime,
          isValid,
        });
      }

      // Sort by creation date (newest first)
      return backups.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    } catch (error) {
      this.logger.error('Failed to list backups:', error);
      throw new BadRequestException(`Failed to list backups: ${error.message}`);
    }
  }

  async deleteBackup(filename: string): Promise<{ message: string }> {
    try {
      const backupPath = this.resolveBackupFile(filename);

      if (!fs.existsSync(backupPath)) {
        throw new NotFoundException('Backup file not found');
      }

      // Delete backup file
      await fs.promises.unlink(backupPath);

      // Delete metadata file if exists
      const metadataPath = path.join(this.backupDir, `${filename}.meta`);
      if (fs.existsSync(metadataPath)) {
        await fs.promises.unlink(metadataPath);
      }

      this.logger.log(`Backup deleted: ${filename}`);
      AuditLogService.record('BACKUP_DELETED', 'system', `Backup ${filename} deleted`);
      return { message: 'Backup deleted successfully' };
    } catch (error) {
      logCaught(this.logger, 'Failed to delete backup', error);
      // 404 / 400 raised above are answers for the caller, not failures to wrap (ES-303)
      if (error instanceof HttpException) throw error;
      throw new BadRequestException(`Failed to delete backup: ${error.message}`);
    }
  }

  /**
   * ES-355 / ES-376: integrity check that never reads a whole large file into memory.
   *  - with a .meta checksum: the file is streamed through SHA-256 and compared (the real proof);
   *  - plain .sql without one: the first and last 64 KB are read; a pg_dump file starts with its header and ends with
   *    "PostgreSQL database dump complete", so a cut-off dump is refused (before, a 20 MB cut was accepted and a dump
   *    above ~512 MB failed with "Invalid string length" and was reported corrupt);
   *  - encrypted .sql.safe (AES-256-CBC, IV in the first 16 bytes): the size must fit whole cipher blocks, the head is
   *    decrypted to check the key and the dump header, and the tail is decrypted (CBC allows decrypting from any block)
   *    to check the padding and the end marker. That takes milliseconds. `deep` decrypts the whole file as well (about
   *    as long as a restore's decrypt step) to prove every block.
   */
  async verifyBackupIntegrity(backupPath: string, deep = false): Promise<boolean> {
    try {
      await fs.promises.access(backupPath, fs.constants.R_OK);
      const stats = await fs.promises.stat(backupPath);
      if (stats.size === 0) return false;

      const filename = path.basename(backupPath);
      if (filename.endsWith('.safe')) {
        if (!(await this.verifyEncryptedBackup(backupPath, stats.size, deep))) return false;
        // backups made from now on carry a SHA-256 of the encrypted file in a .meta file: when there is one, any damaged
        // block anywhere in the file is caught (older .safe files without one only get the structural check above)
        const safeMeta = await this.loadBackupMetadata(filename);
        if (safeMeta?.size !== undefined && safeMeta?.size !== null && Number(safeMeta.size) !== stats.size) return false;
        if (safeMeta?.checksum && deep) return (await this.calculateFileChecksum(backupPath)) === safeMeta.checksum;
        return true;
      }

      if (filename.endsWith('.gz')) {
        // compressed dump: it must start with the gzip magic; the size must be the one recorded; the full check also proves
        // the checksum and that the whole stream unpacks (a cut-off or damaged file fails its CRC)
        if (!(await fileIsGzip(backupPath))) return false;
        const gzMeta = await this.loadBackupMetadata(filename);
        if (gzMeta?.size !== undefined && gzMeta?.size !== null && Number(gzMeta.size) !== stats.size) return false;
        if (!deep) return true;
        if (gzMeta?.checksum && (await this.calculateFileChecksum(backupPath)) !== gzMeta.checksum) return false;
        return gzipIsWhole(backupPath);
      }

      const metadata = await this.loadBackupMetadata(filename);
      if (metadata?.checksum && deep) {
        // full proof: stream the file through SHA-256 (reads the whole file: about 25 s for 2 GB)
        const currentChecksum = await this.calculateFileChecksum(backupPath);
        return currentChecksum === metadata.checksum;
      }
      // quick check (default): the size must equal the size recorded at backup time, and the file must still start and
      // end like a finished pg_dump (a cut-off or half-copied file fails here in milliseconds)
      if (metadata?.size !== undefined && metadata?.size !== null && Number(metadata.size) !== stats.size) return false;

      const head =(await this.readRange(backupPath, 0, Math.min(65536, stats.size))).toString('utf8');
      if (!/PostgreSQL database dump/.test(head) && !/CREATE TABLE/.test(head)) return false;
      const tailStart = Math.max(0, stats.size - 65536);
      const tail = (await this.readRange(backupPath, tailStart, stats.size - tailStart)).toString('utf8');
      return /PostgreSQL database dump complete/.test(tail);
    } catch (error) {
      this.logger.error('Backup integrity check failed:', error);
      return false;
    }
  }

  private async readRange(file: string, start: number, length: number): Promise<Buffer> {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, start);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  private backupKey(): Buffer {
    const k = process.env.BACKUP_ENCRYPTION_KEY;
    if (!k || !k.trim()) throw new Error('BACKUP_ENCRYPTION_KEY is not set in the server settings'); // ES-1094: no built-in fallback key
    return crypto.createHash('sha256').update(k).digest();
  }

  private async verifyEncryptedBackup(file: string, size: number, deep: boolean): Promise<boolean> {
    // 16 bytes IV + whole 16-byte cipher blocks, at least one block
    if (size < 32 || (size - 16) % 16 !== 0) return false;
    const key = this.backupKey();
    const iv = await this.readRange(file, 0, 16);

    // head: decrypt the first blocks (no padding in the middle of a stream) and look for the dump header
    const headLen = Math.min(65536, size - 16);
    const headCipher = await this.readRange(file, 16, headLen - (headLen % 16));
    const dHead = crypto.createDecipheriv('aes-256-cbc', key, iv);
    dHead.setAutoPadding(false);
    const headBytes = Buffer.concat([dHead.update(headCipher), dHead.final()]);
    const zipped = looksGzip(headBytes);
    const headPlain = headBytes.toString('utf8');
    if (!zipped && !/PostgreSQL database dump/.test(headPlain) && !/CREATE TABLE/.test(headPlain)) return false;

    // tail: CBC decrypts block i from block i-1, so the last blocks can be decrypted on their own
    const tailBytes = Math.min(65536, size - 16); // a multiple of 16 (the size was checked above)
    const tailStart = size - tailBytes;
    const prevBlock = await this.readRange(file, tailStart - 16, 16); // the block before (the IV when the tail starts at 16)
    const tailCipher = await this.readRange(file, tailStart, tailBytes);
    const dTail = crypto.createDecipheriv('aes-256-cbc', key, prevBlock);
    let tailPlain: string;
    try {
      tailPlain = Buffer.concat([dTail.update(tailCipher), dTail.final()]).toString('utf8'); // final() checks the padding
    } catch {
      return false; // bad padding: truncated, damaged or wrong key
    }
    // a gzip stream has no readable end: its padding check above and, in the full check, its CRC are the proof
    if (!zipped && !/PostgreSQL database dump complete/.test(tailPlain)) return false;

    if (!deep) return true;
    // deep: every block through the cipher (the final padding check proves the stream is whole)
    return await new Promise<boolean>((resolve) => {
      const dAll = crypto.createDecipheriv('aes-256-cbc', key, iv);
      const input = fs.createReadStream(file, { start: 16 });
      input.on('error', () => resolve(false));
      if (zipped) {
        const gunzip = zlib.createGunzip();
        pipe(input, dAll, gunzip, new Writable({ write(_c, _e, cb) { cb(); } })).then(() => resolve(true), () => resolve(false));
        return;
      }
      dAll.on('data', () => undefined);
      dAll.on('end', () => resolve(true));
      dAll.on('error', () => resolve(false));
      input.pipe(dAll);
    });
  }

  /**
   * One automatic backup, then the clean-up of automatic backups older than keepDays (default BACKUP_RETENTION_DAYS or 30,
   * never below 7). Manual and pre-reset dumps are never touched. Throws when the backup fails: the schedule
   * (backup-schedule.service, controlled from Settings > Backups) records the result and retries. It used to be a fixed
   * cron at 02:00 right here, which only ran if the backend was up at that minute.
   */
  async runAutomaticBackup(keepDays?: number): Promise<BackupResult> {
    this.logger.log('Starting automatic backup');
    const result = await this.createDatabaseBackup('auto');
    this.logger.log(`Automatic backup completed: ${result.filename}`);

    // ES-304: automatic backups older than the keep period are removed after each run; manual and pre-reset dumps are never touched.
    const keep = Math.max(7, Number(keepDays) || Number(process.env.BACKUP_RETENTION_DAYS) || 30);
    await this.cleanupOldBackups(keep);
    try {
      const all = await this.listBackups();
      const gb = all.reduce((t, b: any) => t + (Number(b.size) || 0), 0) / 1024 ** 3;
      this.logger.log(`Backups folder: ${all.length} files, ${gb.toFixed(1)} GB (automatic backups kept ${keep} days)`);
    } catch { /* size report is informational */ }
    return result;
  }

  /** Kept for callers that want the old behaviour: runs one automatic backup and never throws. */
  async automaticBackup() {
    try { await this.runAutomaticBackup(); } catch (error) { this.logger.error('Automatic backup failed:', error); }
  }

  private async cleanupOldBackups(retentionDays: number): Promise<void> {
    try {
      const backups = await this.listBackups();
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

      const oldBackups = backups.filter(backup =>
        backup.createdAt < cutoffDate &&
        (backup.filename.startsWith('auto_') || backup.filename.startsWith('dayend_'))
      );

      for (const backup of oldBackups) {
        await this.deleteBackup(backup.filename);
        this.logger.log(`Deleted old backup: ${backup.filename}`);
      }

      if (oldBackups.length > 0) {
        this.logger.log(`Cleaned up ${oldBackups.length} old backups`);
      }
    } catch (error) {
      this.logger.error('Failed to cleanup old backups:', error);
    }
  }

  private async decryptBackupFile(inputPath: string, outputPath: string): Promise<void> {
    const key = this.backupKey();
    const fh = await fs.promises.open(inputPath, 'r');
    const iv = Buffer.alloc(16);
    try {
      await fh.read(iv, 0, 16, 0);
    } finally {
      await fh.close();
    }
    await new Promise<void>((resolve, reject) => {
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
      const input = fs.createReadStream(inputPath, { start: 16 });
      const output = fs.createWriteStream(outputPath);
      input.on('error', reject);
      decipher.on('error', (e) => reject(new BadRequestException('Cannot decrypt this backup (wrong BACKUP_ENCRYPTION_KEY or damaged file): ' + e.message)));
      output.on('error', reject);
      output.on('finish', () => resolve());
      input.pipe(decipher).pipe(output);
    });
  }

  private buildPgDumpCommand(outputPath: string): string {
    const { host, port, username, database } = this.dbConfig;
    // Use configured pg_dump path from env, fallback to system PATH
    const pgDumpPath = process.env.PG_DUMP_PATH || 'pg_dump';
    return `"${pgDumpPath}" -h ${host} -p ${port} -U ${username} -d ${database} -f "${outputPath}" --clean --if-exists ${LOG_TABLES_DUMP_ARG} ${kovaConversationsDumpArg()} --verbose --no-password`;
  }

  private buildPsqlCommand(inputPath: string): string {
    const { host, port, username, database } = this.dbConfig;

    // ON_ERROR_STOP + one transaction: the first error stops the restore and rolls everything back, so a failed restore
    // can no longer leave a half-restored (or doubled) database that still reports success (ES-374).
    // ES-375: honour PSQL_PATH (psql is often not on PATH on a Windows server), like PG_DUMP_PATH for pg_dump.
    return `"${process.env.PSQL_PATH || 'psql'}" -h ${host} -p ${port} -U ${username} -d ${database} -v ON_ERROR_STOP=1 --single-transaction -f "${inputPath}" --quiet --no-password`;
  }

  /** True when the dump contains DROP ... IF EXISTS statements (made with --clean), so restoring it replaces the tables. */
  private async isCleanDump(filePath: string): Promise<boolean> {
    if (await fileIsGzip(filePath).catch(() => false)) {
      const head = await gzipHead(filePath, 4 * 1024 * 1024);
      return /^DROP (TABLE|VIEW|SEQUENCE|SCHEMA) IF EXISTS/m.test(head.toString('utf8'));
    }
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(4 * 1024 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return /^DROP (TABLE|VIEW|SEQUENCE|SCHEMA) IF EXISTS/m.test(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await fh.close();
    }
  }

  /** True when the member table exists and has rows (the only reliable sign of a database in use). */
  private async databaseHasData(): Promise<boolean> {
    const { host, port, username, database } = this.dbConfig;
    const sql = "SELECT CASE WHEN to_regclass('public.member_master') IS NOT NULL AND EXISTS (SELECT 1 FROM member_master LIMIT 1) THEN 't' ELSE 'f' END";
    const out: any = await execAsync(
      `"${process.env.PSQL_PATH || 'psql'}" -h ${host} -p ${port} -U ${username} -d ${database} -tA -c "${sql}" --no-password`,
      { env: { ...process.env, PGPASSWORD: this.dbConfig.password } },
    );
    return String(out?.stdout ?? '').trim() === 't';
  }

  private async calculateFileChecksum(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);

      stream.on('data', data => hash.update(data));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  private async saveBackupMetadata(backup: BackupResult): Promise<void> {
    try {
      const metadataPath = path.join(this.backupDir, `${backup.filename}.meta`);
      const metadata = {
        filename: backup.filename,
        size: backup.size,
        checksum: backup.checksum,
        createdAt: backup.createdAt,
        durationMs: backup.durationMs ?? null,
      };

      await fs.promises.writeFile(metadataPath, JSON.stringify(metadata, null, 2));
    } catch (error) {
      this.logger.warn('Failed to save backup metadata:', error);
    }
  }

  private async loadBackupMetadata(filename: string): Promise<any> {
    try {
      const metadataPath = path.join(this.backupDir, `${filename}.meta`);

      if (!fs.existsSync(metadataPath)) {
        return null;
      }

      const content = await fs.promises.readFile(metadataPath, 'utf8');
      const metadata = JSON.parse(content);

      // Convert date string back to Date object
      if (metadata.createdAt) {
        metadata.createdAt = new Date(metadata.createdAt);
      }

      return metadata;
    } catch (error) {
      this.logger.warn('Failed to load backup metadata:', error);
      return null;
    }
  }

  private ensureBackupDirectory(): void {
    try {
      if (!fs.existsSync(this.backupDir)) {
        fs.mkdirSync(this.backupDir, { recursive: true });
        this.logger.log(`Created backup directory: ${this.backupDir}`);
      }
    } catch (error) {
      this.logger.error('Failed to create backup directory:', error);
      throw new Error(`Failed to create backup directory: ${error.message}`);
    }
  }
}
