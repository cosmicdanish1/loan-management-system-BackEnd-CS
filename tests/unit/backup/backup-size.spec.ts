import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// pg_dump is never run: exec is replaced and its promisified form is a mock.
const mockExecAsync = jest.fn();
jest.mock('child_process', () => {
  const u = require('util');
  const exec: any = jest.fn();
  exec[u.promisify.custom] = (...a: any[]) => mockExecAsync(...a);
  return { exec };
});

import { BackupService as ModuleBackupService } from '../../../src/modules/backup/backup.service';
import { BackupService as AdminBackupService } from '../../../src/modules/admin/services/backup.service';
import { LOG_TABLES_DUMP_ARG, LOG_TABLES_NO_DATA } from '../../../src/modules/shared/utils/backup-excludes';
import { ServiceLogService, dbQueriesKeepDays } from '../../../src/common/logging/service-log.service';

describe('backups leave the log tables out (a nightly backup had grown to 16 GB)', () => {
  it('the exclusion matches service_log and every partition of it, and is quoted for the shell', () => {
    expect(LOG_TABLES_NO_DATA).toBe('service_log*');
    expect(LOG_TABLES_DUMP_ARG).toBe('--exclude-table-data="service_log*"');
  });

  it('the Database Backup window dump command carries it, next to the options it already had', () => {
    const svc: any = new ModuleBackupService({ get: (_k: string, d?: any) => d } as any, {} as any);
    const cmd: string = svc.buildPgDumpCommand('pg_dump', { host: 'h', port: 5432, username: 'u', database: 'society' }, '/x.sql', { destinationPath: '/', includeSchema: true, includeData: true });
    expect(cmd).toContain(LOG_TABLES_DUMP_ARG);
    expect(cmd).toContain('--clean');
    expect(cmd).toContain('--if-exists');
    expect(cmd).toContain('--file="/x.sql"');
  });

  it('the nightly and day-end backups (admin service) carry it too, including the safety dump before a restore', () => {
    const svc: any = new AdminBackupService({ get: (k: string, d?: any) => ({ BACKUP_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'bkz-')), DB_HOST: 'h', DB_PORT: 5432, DB_USERNAME: 'u', DB_PASSWORD: 'p', DB_DATABASE: 'society' } as any)[k] ?? d } as any);
    const cmd: string = svc.buildPgDumpCommand('/out.sql');
    expect(cmd).toContain(LOG_TABLES_DUMP_ARG);
    expect(cmd).toContain('--clean --if-exists');
    expect(cmd).not.toContain(' p ');
  });
});

describe('an empty dump is a failed backup', () => {
  const build = (dir: string) => {
    const saved: any[] = [];
    const repo: any = { save: jest.fn(async (x: any) => { saved.push(x); return x; }), findOne: jest.fn(async () => null) };
    const cfg: any = { get: (k: string, d?: any) => ({ BACKUP_PATH: dir, DB_HOST: 'h', DB_PORT: 5432, DB_USERNAME: 'u', DB_PASSWORD: 'p', DB_DATABASE: 'society' } as any)[k] ?? d };
    return { svc: new ModuleBackupService(cfg, repo), saved };
  };

  it('createBackup: pg_dump that leaves a 0-byte file is logged as failed and the file is removed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bke-'));
    mockExecAsync.mockImplementation(async (cmd: string) => { fs.writeFileSync(/--file="([^"]+)"/.exec(cmd)![1]!, ''); return {}; });
    const { svc, saved } = build(dir);
    const r = await svc.createBackup({ destinationPath: dir, includeSchema: true, includeData: true } as any);
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/empty file/);
    expect(saved.map((s) => s.status)).toEqual(['failed']);
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('startup sync: an empty .sql file already on disk is recorded as failed, a real one as a success', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bks2-'));
    fs.writeFileSync(path.join(dir, 'backup_empty.sql'), '');
    fs.writeFileSync(path.join(dir, 'backup_real.sql'), '-- PostgreSQL database dump\n');
    const { svc, saved } = build(dir);
    await (svc as any).syncBackupsWithDatabase();
    const by = Object.fromEntries(saved.map((s) => [s.fileName, s.status]));
    expect(by).toEqual({ 'backup_empty.sql': 'failed', 'backup_real.sql': 'success' });
    expect(saved.find((s) => s.fileName === 'backup_empty.sql').errorMessage).toMatch(/empty/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('the SQL query log is kept by age and cannot outgrow the sweep', () => {
  const mkSvc = (handler: (sql: string, p?: any[]) => any) => {
    const calls: { sql: string; p?: any[] }[] = [];
    const ds: any = { query: jest.fn(async (sql: string, p?: any[]) => { calls.push({ sql, p }); return handler(sql, p); }) };
    const svc: any = new ServiceLogService(ds);
    svc.ready = true;
    return { svc: svc as ServiceLogService, calls, ds };
  };

  it('keeps one day by default and reads SERVICE_LOG_DB_QUERIES_DAYS, never below one', () => {
    const before = process.env.SERVICE_LOG_DB_QUERIES_DAYS;
    try {
      delete process.env.SERVICE_LOG_DB_QUERIES_DAYS; expect(dbQueriesKeepDays()).toBe(1);
      process.env.SERVICE_LOG_DB_QUERIES_DAYS = '5'; expect(dbQueriesKeepDays()).toBe(5);
      process.env.SERVICE_LOG_DB_QUERIES_DAYS = '0'; expect(dbQueriesKeepDays()).toBe(1);
      process.env.SERVICE_LOG_DB_QUERIES_DAYS = '-3'; expect(dbQueriesKeepDays()).toBe(1);
    } finally { if (before === undefined) delete process.env.SERVICE_LOG_DB_QUERIES_DAYS; else process.env.SERVICE_LOG_DB_QUERIES_DAYS = before; }
  });

  it('purgeOldDbQueries deletes only old rows of the query log, in batches, until a batch comes back short', async () => {
    const answers = [Array(5000).fill({}), Array(5000).fill({}), Array(1200).fill({})];
    const { svc, calls } = mkSvc(() => answers.shift() ?? []);
    expect(await svc.purgeOldDbQueries(2)).toBe(11200);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.sql).toMatch(/DELETE FROM service_log_db_queries/);
    expect(calls[0]!.sql).toMatch(/created_at < now\(\) - make_interval\(days => \$1\)/);
    expect(calls[0]!.p).toEqual([2, 5000]);
  });

  it('purgeOldDbQueries does nothing when there is nothing old', async () => {
    const { svc, calls } = mkSvc(() => []);
    expect(await svc.purgeOldDbQueries(2)).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('the hourly size budget ignores the query log: it neither counts it nor deletes from it', async () => {
    const { svc, calls } = mkSvc((sql) => {
      if (/SUM\(pg_total_relation_size/.test(sql)) return [{ bytes: String(2 * 1024 ** 3) }]; // over the 1 GB budget
      if (/DELETE FROM service_log_db_queries/.test(sql)) return [];
      if (/DELETE FROM service_log\b/.test(sql)) return [];
      return [];
    });
    await svc.enforceStorageBudget();
    const size = calls.find((c) => /SUM\(pg_total_relation_size/.test(c.sql))!;
    expect(size.sql).toMatch(/table_name <> \$1/);
    expect(size.p).toEqual(['service_log_db_queries']);
    const del = calls.find((c) => /DELETE FROM service_log\s/.test(c.sql) && !/db_queries/.test(c.sql))!;
    expect(del.sql).toMatch(/service <> 'db-queries'/);
  });

  it('a sweep that finds the budget fine only purges the old query log rows', async () => {
    const { svc, calls } = mkSvc((sql) => (/SUM\(pg_total_relation_size/.test(sql) ? [{ bytes: '1000' }] : []));
    await svc.enforceStorageBudget();
    expect(calls.some((c) => /DELETE FROM service_log_db_queries/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /DELETE FROM service_log\s/.test(c.sql) && !/db_queries/.test(c.sql))).toBe(false);
  });
});
