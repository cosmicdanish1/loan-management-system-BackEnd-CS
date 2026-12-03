import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  BackupScheduleService, defaultSettings, isDue, latestSlot, nextSlot, parseTime, validateSettings,
  MAX_ATTEMPTS_PER_SLOT, RETRY_MINUTES,
} from '../../../src/modules/admin/services/backup-schedule.service';

const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m, 0, 0); // December 2026, local time

describe('backup schedule: the clock rules', () => {
  it('parses clock times', () => {
    expect(parseTime('02:00')).toEqual({ h: 2, m: 0 });
    expect(parseTime('2:05')).toEqual({ h: 2, m: 5 });
    expect(parseTime('23:59')).toEqual({ h: 23, m: 59 });
    for (const bad of ['24:00', '12:60', '2', 'abc', '', null, undefined, '12:5']) expect(parseTime(bad as any)).toBeNull();
  });

  it('the latest slot is today once its time has come, else yesterday', () => {
    expect(latestSlot(at(5, 2, 0), '02:00')).toEqual(at(5, 2, 0));
    expect(latestSlot(at(5, 15, 30), '02:00')).toEqual(at(5, 2, 0));
    expect(latestSlot(at(5, 1, 59), '02:00')).toEqual(at(4, 2, 0));
  });

  it('the next slot is today before its time, else tomorrow', () => {
    expect(nextSlot(at(5, 1, 0), '02:00')).toEqual(at(5, 2, 0));
    expect(nextSlot(at(5, 2, 0), '02:00')).toEqual(at(6, 2, 0));
    expect(nextSlot(at(5, 23, 0), '02:00')).toEqual(at(6, 2, 0));
    expect(nextSlot(at(31, 23, 0), '02:00')).toEqual(new Date(2027, 0, 1, 2, 0));
  });

  describe('isDue', () => {
    it('runs at the scheduled minute when nothing was done since the last slot', () => {
      expect(isDue(at(5, 2, 0), '02:00', at(4, 2, 1), 'success', 0)).toBe(true);
    });
    it('does not run again once an attempt was made in this slot', () => {
      expect(isDue(at(5, 2, 1), '02:00', at(5, 2, 0), 'success', 1)).toBe(false);
      expect(isDue(at(5, 14, 0), '02:00', at(5, 2, 0), 'success', 1)).toBe(false);
    });
    it('catches up a missed night as soon as the backend is up, even the same morning before the next slot', () => {
      // last backup two nights ago, backend starts at 10:00: the 02:00 slot of today passed unattended
      expect(isDue(at(5, 10, 0), '02:00', at(3, 2, 0), 'success', 0)).toBe(true);
      // backend starts at 01:00: yesterday 02:00 slot was missed (last backup the day before)
      expect(isDue(at(5, 1, 0), '02:00', at(3, 2, 0), 'success', 0)).toBe(true);
    });
    it('does not catch up when yesterday was covered and today has not come yet', () => {
      expect(isDue(at(5, 1, 0), '02:00', at(4, 2, 1), 'success', 0)).toBe(false);
    });
    it('a first run with no history is due', () => {
      expect(isDue(at(5, 10, 0), '02:00', null, null, 0)).toBe(true);
    });
    it('retries a failed attempt after an hour, up to three times a slot, never sooner', () => {
      const failed = at(5, 2, 0);
      expect(isDue(at(5, 2, 30), '02:00', failed, 'failed', 1)).toBe(false);
      expect(isDue(new Date(failed.getTime() + RETRY_MINUTES * 60_000), '02:00', failed, 'failed', 1)).toBe(true);
      expect(isDue(at(5, 9, 0), '02:00', failed, 'failed', MAX_ATTEMPTS_PER_SLOT)).toBe(false);
    });
    it('works with any time of day', () => {
      expect(isDue(at(5, 22, 30), '22:30', at(4, 22, 31), 'success', 0)).toBe(true);
      expect(isDue(at(5, 22, 29), '22:30', at(4, 22, 31), 'success', 0)).toBe(false);
    });
  });
});

describe('backup schedule: settings checks', () => {
  const cur = { enabled: true, time: '02:00', keepDays: 30 };
  it('keeps what is not sent and cleans what is', () => {
    expect(validateSettings({ enabled: false }, cur)).toEqual({ enabled: false, time: '02:00', keepDays: 30 });
    expect(validateSettings({ time: '3:05', keepDays: 60 }, cur)).toEqual({ enabled: true, time: '03:05', keepDays: 60 });
  });
  it('refuses a bad value with a message that says what to fix', () => {
    expect(() => validateSettings({ enabled: 'yes' }, cur)).toThrow(BadRequestException);
    expect(() => validateSettings({ time: '25:00' }, cur)).toThrow(/clock time/);
    expect(() => validateSettings({ keepDays: 3 }, cur)).toThrow(/7 to 365/);
    expect(() => validateSettings({ keepDays: 400 }, cur)).toThrow(/7 to 365/);
    expect(() => validateSettings({ keepDays: 7.5 }, cur)).toThrow(BadRequestException);
  });
  it('the defaults are on, 02:00, and the retention from the server settings (7 to 365)', () => {
    const before = process.env.BACKUP_RETENTION_DAYS;
    try {
      delete process.env.BACKUP_RETENTION_DAYS; expect(defaultSettings()).toEqual({ enabled: true, time: '02:00', keepDays: 30 });
      process.env.BACKUP_RETENTION_DAYS = '14'; expect(defaultSettings().keepDays).toBe(14);
      process.env.BACKUP_RETENTION_DAYS = '2'; expect(defaultSettings().keepDays).toBe(7);
    } finally { if (before === undefined) delete process.env.BACKUP_RETENTION_DAYS; else process.env.BACKUP_RETENTION_DAYS = before; }
  });
});

describe('BackupScheduleService', () => {
  function build(opts: { stored?: Record<string, string>; files?: { filename: string; createdAt: Date }[]; backupFails?: boolean } = {}) {
    const store = new Map<string, string>(Object.entries(opts.stored ?? {}));
    const logRows: any[] = [];
    const ds: any = {
      query: jest.fn(async (sql: string, p?: any[]) => {
        if (/SELECT key, value FROM backup_schedule_settings/.test(sql)) return [...store].map(([key, value]) => ({ key, value }));
        if (/INSERT INTO backup_schedule_settings/.test(sql)) { store.set(p![0], p![1]); return []; }
        if (/INSERT INTO backup_log/.test(sql)) { logRows.push(p); return []; }
        return [];
      }),
    };
    const backups: any = {
      listBackups: jest.fn(async () => opts.files ?? []),
      runAutomaticBackup: jest.fn(async (keep: number) => { if (opts.backupFails) throw new Error('disk full'); return { filename: 'auto_x.sql.gz', path: '/b/auto_x.sql.gz', size: 123, keep }; }),
    };
    return { svc: new BackupScheduleService(ds, backups), store, logRows, backups, ds };
  }

  it('is on at 02:00 with the default keep days until changed', async () => {
    const { svc } = build();
    expect(await svc.getSettings()).toMatchObject({ enabled: true, time: '02:00' });
  });

  it('saves the settings, remembers who changed them, and answers with the new status', async () => {
    const { svc, store, ds } = build();
    const s = await svc.updateSettings({ enabled: false, time: '23:15', keepDays: 90 }, 'admin1');
    expect(store.get('auto.enabled')).toBe('false');
    expect(store.get('auto.time')).toBe('23:15');
    expect(store.get('auto.keep_days')).toBe('90');
    expect(s).toMatchObject({ enabled: false, time: '23:15', keepDays: 90, nextRunAt: null });
    expect(ds.query.mock.calls.filter((c: any) => /INSERT INTO backup_schedule_settings/.test(c[0])).every((c: any) => c[1][2] === 'admin1')).toBe(true);
  });

  it('refuses bad settings and saves nothing', async () => {
    const { svc, store } = build();
    await expect(svc.updateSettings({ time: 'noon' })).rejects.toBeInstanceOf(BadRequestException);
    expect(store.size).toBe(0);
  });

  it('tick: does nothing when automatic backup is switched off', async () => {
    const { svc, backups } = build({ stored: { 'auto.enabled': 'false' } });
    expect(await svc.tick(at(5, 12, 0))).toBe(false);
    expect(backups.runAutomaticBackup).not.toHaveBeenCalled();
  });

  it('tick: a missed night is caught up, recorded, and not repeated the next minute', async () => {
    const { svc, backups, store, logRows } = build({ files: [{ filename: 'auto_old.sql', createdAt: at(1, 2, 0) }] });
    expect(await svc.tick(at(5, 9, 0))).toBe(true);
    expect(backups.runAutomaticBackup).toHaveBeenCalledWith(30);
    expect(store.get('last.status')).toBe('success');
    expect(store.get('last.file')).toBe('auto_x.sql.gz');
    expect(logRows).toHaveLength(1);
    expect(logRows[0][0]).toBe('auto_x.sql.gz');
    // the recorded attempt is "now" in real time; ask again just after it in real time
    expect(await svc.tick(new Date(Date.now() + 60_000))).toBe(false);
    expect(backups.runAutomaticBackup).toHaveBeenCalledTimes(1);
  });

  it('tick: with a recent backup already on disk it does not run', async () => {
    const { svc, backups } = build({ files: [{ filename: 'auto_new.sql', createdAt: at(5, 2, 1) }] });
    expect(await svc.tick(at(5, 12, 0))).toBe(false);
    expect(backups.runAutomaticBackup).not.toHaveBeenCalled();
  });

  it('tick: a failed backup is recorded as failed with the reason, and a history row says failed', async () => {
    const { svc, store, logRows } = build({ backupFails: true });
    expect(await svc.tick(at(5, 9, 0))).toBe(true);
    expect(store.get('last.status')).toBe('failed');
    expect(store.get('last.error')).toBe('disk full');
    expect(logRows[0][3]).toBe('failed');
    const st = await svc.getStatus();
    expect(st.lastStatus).toBe('failed');
    expect(st.lastError).toBe('disk full');
  });

  it('status: shows the next run, and overdue when a slot passed without a backup', async () => {
    const { svc } = build({ files: [{ filename: 'auto_old.sql', createdAt: at(1, 2, 0) }] });
    const st = await svc.getStatus(at(5, 9, 0));
    expect(st.nextRunAt).toBe(at(6, 2, 0).toISOString());
    expect(st.overdue).toBe(true);
    const ok = await build({ files: [{ filename: 'auto_new.sql', createdAt: at(5, 2, 1) }] }).svc.getStatus(at(5, 9, 0));
    expect(ok.overdue).toBe(false);
    expect(ok.lastAttemptAt).toBe(at(5, 2, 1).toISOString());
  });

  it('run now: starts a backup at once, and a second request while it runs is a conflict', async () => {
    const { svc, backups } = build();
    let release: () => void = () => undefined;
    backups.runAutomaticBackup.mockImplementationOnce(() => new Promise((r) => { release = () => r({ filename: 'auto_m.sql.gz', path: '/b', size: 1 }); }));
    const first = await svc.runNow('admin1');
    expect(first.running).toBe(true);
    await expect(svc.runNow('admin1')).rejects.toBeInstanceOf(ConflictException);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect((await svc.getStatus()).running).toBe(false);
    expect((await svc.getStatus()).lastFile).toBe('auto_m.sql.gz');
  });
});
