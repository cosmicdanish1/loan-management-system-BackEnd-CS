// ES-1094: the backup code no longer falls back to a built-in key, so the tests supply one
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'test-backup-key';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as crypto from 'crypto';
import { BadRequestException, InternalServerErrorException } from '@nestjs/common';

// pg_dump and psql are never run: exec is replaced and every command is recorded.
const mockExecAsync = jest.fn();
jest.mock('child_process', () => {
  const u = require('util');
  const exec: any = jest.fn();
  exec[u.promisify.custom] = (...a: any[]) => mockExecAsync(...a);
  return { exec };
});

import { BackupService as AdminBackup } from '../../../src/modules/admin/services/backup.service';
import { BackupService as WindowBackup } from '../../../src/modules/backup/backup.service';
import { compressionOn, fileIsGzip, gunzipFile, gzipFile, gzipHead, gzipIsWhole, looksGzip } from '../../../src/modules/shared/utils/backup-compress';

const DUMP = '-- PostgreSQL database dump\n\nDROP TABLE IF EXISTS public.ledger;\nCREATE TABLE public.ledger (a int);\nCOPY public.ledger FROM stdin;\n' + '1\n'.repeat(5000) + '\\.\n-- PostgreSQL database dump complete\n';
const PLAIN_NO_CLEAN = '-- PostgreSQL database dump\nCREATE TABLE public.ledger (a int);\n-- PostgreSQL database dump complete\n';

describe('backup compression', () => {
  let dir: string; let svc: AdminBackup;
  const cfg = () => ({ get: (k: string, d?: any) => ({ BACKUP_DIR: dir, BACKUP_PATH: dir, DB_HOST: 'h', DB_PORT: 5432, DB_USERNAME: 'u', DB_PASSWORD: 'pw', DB_DATABASE: 'society' } as any)[k] ?? d }) as any;
  const before = process.env.BACKUP_COMPRESS;
  /** psql's input file, read at the moment psql "runs" (the temporary file is deleted afterwards) */
  const psqlInputs: string[] = [];
  const hasData = (has: boolean) => mockExecAsync.mockImplementation(async (cmd: string) => {
    if (/-tA -c/.test(cmd)) return { stdout: has ? 't\n' : 'f\n' };
    if (/psql/.test(cmd) && /-f "/.test(cmd)) psqlInputs.push(fs.readFileSync(/-f "([^"]+)"/.exec(cmd)![1]!, 'utf8'));
    return {};
  });

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bz-')); mockExecAsync.mockReset(); psqlInputs.length = 0; delete process.env.BACKUP_COMPRESS; svc = new AdminBackup(cfg()); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); if (before === undefined) delete process.env.BACKUP_COMPRESS; else process.env.BACKUP_COMPRESS = before; });

  const dumpWith = (text: string) => mockExecAsync.mockImplementation(async (cmd: string) => { fs.writeFileSync(/-f "([^"]+)"/.exec(cmd)![1]!, text); return {}; });
  const gzFile = (name: string, text = DUMP) => { const p = path.join(dir, name); fs.writeFileSync(p, zlib.gzipSync(Buffer.from(text))); return p; };

  describe('helpers', () => {
    it('are on by default and off with BACKUP_COMPRESS=false', () => {
      expect(compressionOn()).toBe(true);
      process.env.BACKUP_COMPRESS = 'false'; expect(compressionOn()).toBe(false);
      process.env.BACKUP_COMPRESS = 'FALSE '; expect(compressionOn()).toBe(false);
      process.env.BACKUP_COMPRESS = 'true'; expect(compressionOn()).toBe(true);
    });
    it('spot gzip by its first two bytes only', async () => {
      expect(looksGzip(Buffer.from([0x1f, 0x8b, 8]))).toBe(true);
      expect(looksGzip(Buffer.from('-- PostgreSQL'))).toBe(false);
      expect(looksGzip(Buffer.from([0x1f]))).toBe(false);
      expect(await fileIsGzip(gzFile('a.gz'))).toBe(true);
      fs.writeFileSync(path.join(dir, 'p.sql'), DUMP);
      expect(await fileIsGzip(path.join(dir, 'p.sql'))).toBe(false);
    });
    it('round trip and a real size saving on a SQL dump', async () => {
      const plain = path.join(dir, 'x.sql'); fs.writeFileSync(plain, DUMP);
      await gzipFile(plain, plain + '.gz');
      expect(fs.statSync(plain + '.gz').size).toBeLessThan(fs.statSync(plain).size / 3);
      await gunzipFile(plain + '.gz', plain + '.back');
      expect(fs.readFileSync(plain + '.back', 'utf8')).toBe(DUMP);
      expect((await gzipHead(plain + '.gz', 40)).toString()).toBe(DUMP.slice(0, 40));
    });
    it('say a cut-off or damaged gzip is not whole', async () => {
      const good = gzFile('g.gz'); expect(await gzipIsWhole(good)).toBe(true);
      const buf = fs.readFileSync(good); fs.writeFileSync(path.join(dir, 'cut.gz'), buf.subarray(0, buf.length - 10));
      expect(await gzipIsWhole(path.join(dir, 'cut.gz'))).toBe(false);
      const bad = Buffer.from(buf); bad[Math.floor(bad.length / 2)]! ^= 0xff; fs.writeFileSync(path.join(dir, 'bad.gz'), bad);
      expect(await gzipIsWhole(path.join(dir, 'bad.gz'))).toBe(false);
    });
  });

  describe('createDatabaseBackup (nightly, day-end and manual backups of the admin service)', () => {
    it('writes name.sql.gz that unpacks to the dump, removes the plain file, and records the size and checksum of the gz', async () => {
      dumpWith(DUMP);
      const r = await svc.createDatabaseBackup('manual');
      expect(r.filename).toMatch(/\.sql\.gz$/);
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))).toEqual([]);
      expect(zlib.gunzipSync(fs.readFileSync(r.path)).toString()).toBe(DUMP);
      expect(r.size).toBe(fs.statSync(r.path).size);
      expect(r.checksum).toBe(crypto.createHash('sha256').update(fs.readFileSync(r.path)).digest('hex'));
      expect(JSON.parse(fs.readFileSync(r.path + '.meta', 'utf8')).filename).toBe(r.filename);
      expect(r.size).toBeLessThan(Buffer.byteLength(DUMP) / 3);
    });
    it('BACKUP_COMPRESS=false keeps the plain .sql as before', async () => {
      process.env.BACKUP_COMPRESS = 'false'; dumpWith(DUMP);
      const r = await svc.createDatabaseBackup('manual');
      expect(r.filename).toMatch(/\.sql$/);
      expect(fs.readFileSync(r.path, 'utf8')).toBe(DUMP);
    });
    it('an empty dump is a failed backup, and nothing is left behind', async () => {
      dumpWith('');
      await expect(svc.createDatabaseBackup('manual')).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(fs.readdirSync(dir).filter((f) => !f.endsWith('.meta'))).toEqual([]);
    });
    it('the backup is listed with its .sql.gz name', async () => {
      dumpWith(DUMP); const r = await svc.createDatabaseBackup('manual');
      expect((await svc.listBackups()).map((b) => b.filename)).toEqual([r.filename]);
    });
  });

  describe('verify', () => {
    it('a good .sql.gz is valid, quickly and fully', async () => {
      dumpWith(DUMP); const r = await svc.createDatabaseBackup('m');
      expect(await svc.verifyBackupByName(r.filename)).toBe(true);
      expect(await svc.verifyBackupByName(r.filename, true)).toBe(true);
    });
    it('a damaged one is caught by the full check, a size change by both, and a non-gzip file by both', async () => {
      dumpWith(DUMP); const r = await svc.createDatabaseBackup('m');
      const buf = fs.readFileSync(r.path); const bad = Buffer.from(buf); bad[Math.floor(bad.length / 2)]! ^= 0xff;
      fs.writeFileSync(r.path, bad);
      expect(await svc.verifyBackupByName(r.filename, true)).toBe(false); // checksum differs
      fs.writeFileSync(r.path, buf.subarray(0, buf.length - 5));
      expect(await svc.verifyBackupByName(r.filename)).toBe(false); // size differs from the recorded one
      fs.writeFileSync(path.join(dir, 'fake.sql.gz'), 'not gzip at all');
      expect(await svc.verifyBackupByName('fake.sql.gz')).toBe(false);
      expect(await svc.verifyBackupByName('fake.sql.gz', true)).toBe(false);
    });
  });

  describe('restore', () => {
    it('a .sql.gz is unpacked for psql, the plain text reaches psql unchanged, and the temporary file is removed', async () => {
      hasData(true);
      dumpWith(DUMP); const r = await svc.createDatabaseBackup('m');
      hasData(true);
      const res = await svc.restoreDatabase(r.filename);
      expect(res.success).toBe(true);
      expect(psqlInputs).toEqual([DUMP]);
      expect(fs.readdirSync(os.tmpdir()).filter((f) => /^restore_\d+_plain\.sql$/.test(f))).toEqual([]);
    });
    it('a compressed dump made without --clean is refused over a database that has data, like a plain one', async () => {
      gzFile('old.sql.gz', PLAIN_NO_CLEAN); hasData(true);
      await expect(svc.restoreDatabase('old.sql.gz')).rejects.toThrow(/duplicate every record/);
      expect(psqlInputs).toEqual([]);
    });
    it('a compressed dump made without --clean can go into an empty database', async () => {
      gzFile('old.sql.gz', PLAIN_NO_CLEAN); hasData(false);
      expect((await svc.restoreDatabase('old.sql.gz')).success).toBe(true);
      expect(psqlInputs).toEqual([PLAIN_NO_CLEAN]);
    });
    it('an old plain .sql backup still restores', async () => {
      fs.writeFileSync(path.join(dir, 'old.sql'), DUMP); hasData(true);
      expect((await svc.restoreDatabase('old.sql')).success).toBe(true);
      expect(psqlInputs).toEqual([DUMP]);
    });
  });

  describe('the Database Backup window: gzip inside the encryption', () => {
    /** make an encrypted backup with the window module the way createBackup does */
    const makeSafe = async (name: string, text: string, compress: boolean) => {
      const win: any = new WindowBackup({ get: (k: string, d?: any) => d } as any, {} as any);
      const plain = path.join(dir, name.replace(/\.safe$/, ''));
      fs.writeFileSync(plain, text);
      if (!compress) process.env.BACKUP_COMPRESS = 'false'; else delete process.env.BACKUP_COMPRESS;
      await win.encryptFile(plain, path.join(dir, name), process.env.BACKUP_ENCRYPTION_KEY || 'default_secret_key');
      fs.unlinkSync(plain);
      delete process.env.BACKUP_COMPRESS;
      return path.join(dir, name);
    };

    it('the encrypted file of a compressed dump is much smaller than the encrypted plain one', async () => {
      const a = await makeSafe('z.sql.safe', DUMP, true);
      const b = await makeSafe('p.sql.safe', DUMP, false);
      expect(fs.statSync(a).size).toBeLessThan(fs.statSync(b).size / 3);
    });
    it('verify accepts it quickly and fully; the full check catches a damaged block', async () => {
      const a = await makeSafe('z.sql.safe', DUMP, true);
      expect(await svc.verifyBackupIntegrity(a)).toBe(true);
      expect(await svc.verifyBackupIntegrity(a, true)).toBe(true);
      const buf = fs.readFileSync(a); const bad = Buffer.from(buf); bad[Math.floor(bad.length / 2)]! ^= 0xff;
      fs.writeFileSync(a, bad);
      expect(await svc.verifyBackupIntegrity(a, true)).toBe(false);
    });
    it('a plain-text encrypted backup (made before compression) still verifies, and a cut-off one still does not', async () => {
      const p = await makeSafe('p.sql.safe', DUMP, false);
      expect(await svc.verifyBackupIntegrity(p)).toBe(true);
      expect(await svc.verifyBackupIntegrity(p, true)).toBe(true);
      const cutText = await makeSafe('c.sql.safe', '-- PostgreSQL database dump\nCREATE TABLE t (a int);\n', false);
      expect(await svc.verifyBackupIntegrity(cutText)).toBe(false);
    });
    it('restore decrypts, unpacks and hands psql the original text; the plain-text one still restores', async () => {
      await makeSafe('z.sql.safe', DUMP, true);
      hasData(true);
      expect((await svc.restoreDatabase('z.sql.safe')).success).toBe(true);
      expect(psqlInputs).toEqual([DUMP]);
      await makeSafe('p.sql.safe', DUMP + '-- again\n', false);
      expect((await svc.restoreDatabase('p.sql.safe')).success).toBe(true);
      expect(psqlInputs[1]).toBe(DUMP + '-- again\n');
      expect(fs.readdirSync(os.tmpdir()).filter((f) => /^restore_\d+(_plain)?\.sql$/.test(f))).toEqual([]);
    });
  });
});
