import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LogRetentionService } from '../../../src/common/logging/log-retention.service';
import { clipQueryText, sqlLogDecision } from '../../../src/common/logging/sql-log-budget';

const HOUR = 3600 * 1000;
function put(dir: string, name: string, bytes: number, ageMs: number) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 65));
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(p, t, t);
}
const cfg = (dir: string, extra: Record<string, string> = {}) =>
  ({ get: (k: string, d?: any) => ({ LOG_FILE_PATH: dir, ...extra } as any)[k] ?? d }) as any;
const day = (offset: number) => {
  const d = new Date(Date.now() - offset * 24 * HOUR);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

describe('ES-1149 log retention reclaims raw rotated files', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('deletes closed raw rotations and duplicates of a .gz, but keeps the newest rotation and the open file', async () => {
    const d = day(0);
    put(dir, `db-queries-${d}.log`, 10, 0); // open file
    put(dir, `db-queries-${d}.log.1`, 10, 3 * HOUR); // closed raw rotation
    put(dir, `db-queries-${d}.log.2`, 10, 3 * HOUR); // closed raw rotation
    put(dir, `db-queries-${d}.log.3`, 10, 3 * HOUR); // newest rotation: may still be open
    put(dir, `db-queries-${d}.log.2.gz`, 5, 3 * HOUR);
    const svc = new LogRetentionService(cfg(dir, { LOG_DB_QUERIES_MAX_AGE_DAYS: '0.0001' }));
    await svc.enforceRetention();
    const left = fs.readdirSync(dir).filter((n) => n.startsWith('db-queries'));
    expect(left).toEqual(expect.arrayContaining([`db-queries-${d}.log`, `db-queries-${d}.log.3`]));
    expect(left).not.toContain(`db-queries-${d}.log.1`);
  });

  it('keeps the SQL log inside its own budget and does not touch audit or error logs', async () => {
    const d = day(1);
    for (let i = 1; i <= 4; i++) put(dir, `db-queries-${d}.log.${i}`, 400_000, (10 - i) * HOUR);
    put(dir, `audit-${d}.log`, 1000, 5 * HOUR);
    put(dir, `error-${d}.log`, 1000, 5 * HOUR);
    const svc = new LogRetentionService(cfg(dir, { LOG_DB_QUERIES_MAX_GB: '0.0008' })); // ~0.86 MB
    await svc.enforceRetention();
    const names = fs.readdirSync(dir);
    expect(names).toContain(`audit-${d}.log`);
    expect(names).toContain(`error-${d}.log`);
    const dbBytes = names.filter((n) => n.startsWith('db-queries')).reduce((s, n) => s + fs.statSync(path.join(dir, n)).size, 0);
    expect(dbBytes).toBeLessThanOrEqual(0.0008 * 1024 ** 3);
  });

  it('removes the SQL log after its short age limit but keeps audit logs for a year', async () => {
    const d = day(10);
    put(dir, `db-queries-${d}.log`, 10, 10 * 24 * HOUR);
    put(dir, `audit-${d}.log`, 10, 10 * 24 * HOUR);
    const svc = new LogRetentionService(cfg(dir));
    await svc.enforceRetention();
    const names = fs.readdirSync(dir);
    expect(names).not.toContain(`db-queries-${d}.log`);
    expect(names).toContain(`audit-${d}.log`);
  });
});

describe('ES-1150 SQL log budget', () => {
  it('always logs writes and clips very long statements', () => {
    expect(sqlLogDecision('INSERT INTO t VALUES (1)')).toBe('log');
    expect(clipQueryText('x'.repeat(5000)).length).toBeLessThan(1600);
  });
});
