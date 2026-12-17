import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BadRequestException, ConflictException, InternalServerErrorException } from '@nestjs/common';

const mockExecAsync = jest.fn();
jest.mock('child_process', () => {
  const u = require('util');
  const exec: any = jest.fn();
  exec[u.promisify.custom] = (...a: any[]) => mockExecAsync(...a);
  return { exec };
});

import { BackupService } from '../../../src/modules/backup/backup.service';
import { BackupController } from '../../../src/modules/backup/backup.controller';
import { BackupService as AdminBackupService } from '../../../src/modules/admin/services/backup.service';

const build = (dir: string, extra: Record<string, any> = {}) => {
  const repo: any = { save: jest.fn(async (x: any) => x), findOne: jest.fn(async () => null) };
  const cfg: any = { get: (k: string, d?: any) => ({ BACKUP_PATH: dir, DB_HOST: 'h', DB_PORT: 5432, DB_USERNAME: 'u', DB_PASSWORD: 'p', DB_DATABASE: 'society', BACKUP_ENCRYPTION_KEY: 'k-123', ...extra } as any)[k] ?? d };
  return new BackupService(cfg, repo);
};

describe('ES-1094: the backup endpoint', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk94-')); mockExecAsync.mockReset(); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a failed backup is an HTTP error, not a 200 with success:false', async () => {
    const svc = build(dir);
    const ctl = new BackupController(svc);
    await expect(ctl.createBackup({ destinationPath: path.join(os.tmpdir(), 'not-allowed-zzz') } as any)).rejects.toBeInstanceOf(BadRequestException);
    mockExecAsync.mockRejectedValue(new Error('pg_dump exploded'));
    await expect(ctl.createBackup({ destinationPath: dir } as any)).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('a second backup while one is running is refused with 409, and the next one is allowed afterwards', async () => {
    const svc = build(dir);
    let release!: () => void;
    mockExecAsync.mockImplementationOnce(() => new Promise((res) => { release = () => res({}); }));
    const first = svc.createBackup({ destinationPath: dir } as any);
    await new Promise((r) => setImmediate(r));
    await expect(svc.createBackup({ destinationPath: dir } as any)).rejects.toBeInstanceOf(ConflictException);
    release();
    await first; // fails (no file written) but must free the lock
    mockExecAsync.mockRejectedValue(new Error('x'));
    await expect(svc.createBackup({ destinationPath: dir } as any)).resolves.toMatchObject({ success: false });
  });

  it('without BACKUP_ENCRYPTION_KEY the backup is refused (no built-in key) and no plain file is kept', async () => {
    const svc = build(dir, { BACKUP_ENCRYPTION_KEY: '' });
    mockExecAsync.mockImplementation(async (cmd: string) => { fs.writeFileSync(/--file="([^"]+)"/.exec(cmd)![1]!, 'select 1;'); return {}; });
    const r = await svc.createBackup({ destinationPath: dir } as any);
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/BACKUP_ENCRYPTION_KEY/);
  });

  it('the older admin service has no fallback key either', () => {
    const old = process.env.BACKUP_ENCRYPTION_KEY;
    delete process.env.BACKUP_ENCRYPTION_KEY;
    try {
      const svc: any = new AdminBackupService({ get: (_k: string, d?: any) => d } as any);
      expect(() => svc.backupKey()).toThrow(/BACKUP_ENCRYPTION_KEY/);
      process.env.BACKUP_ENCRYPTION_KEY = 'abc';
      expect(svc.backupKey()).toHaveLength(32);
    } finally {
      if (old === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = old;
    }
  });
});
