// ES-1032: restoring the app's own backup failed on "cannot drop inherited constraint service_log_transactions_pkey".
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HttpException } from '@nestjs/common';
import { isInheritedConstraintDrop, writeRestorableCopy, InheritedDropFilter } from '../../../src/modules/shared/utils/restore-filter';
import { BackupController } from '../../../src/modules/admin/controllers/backup.controller';

const DROP = 'ALTER TABLE IF EXISTS ONLY public.service_log_transactions DROP CONSTRAINT IF EXISTS service_log_transactions_pkey;';

describe('ES-1032 isInheritedConstraintDrop', () => {
  it('matches the line the dump has for a service_log partition', () => {
    expect(isInheritedConstraintDrop(DROP)).toBe(true);
    expect(isInheritedConstraintDrop(DROP + '\r')).toBe(true);
    expect(isInheritedConstraintDrop('ALTER TABLE ONLY public.service_log_x DROP CONSTRAINT service_log_x_pkey;')).toBe(true);
  });
  it('leaves every other constraint drop alone, including real tables and the parent', () => {
    expect(isInheritedConstraintDrop('ALTER TABLE IF EXISTS ONLY public.ledger DROP CONSTRAINT IF EXISTS ledger_pkey;')).toBe(false);
    expect(isInheritedConstraintDrop('ALTER TABLE IF EXISTS ONLY public.service_log DROP CONSTRAINT IF EXISTS service_log_pkey;')).toBe(false);
    expect(isInheritedConstraintDrop('ALTER TABLE ONLY public.service_log_transactions ADD CONSTRAINT service_log_transactions_pkey PRIMARY KEY (id, service);')).toBe(false);
    expect(isInheritedConstraintDrop('DROP TABLE IF EXISTS public.service_log_transactions;')).toBe(false);
  });
});

describe('ES-1032 writeRestorableCopy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es1032-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('removes only the partition constraint drops and keeps every other byte, in a file larger than one chunk', async () => {
    const body = [
      '--', 'DROP INDEX IF EXISTS public.idx_a;', DROP,
      'ALTER TABLE IF EXISTS ONLY public.service_log_audit DROP CONSTRAINT IF EXISTS service_log_audit_pkey;',
      'ALTER TABLE IF EXISTS ONLY public.ledger DROP CONSTRAINT IF EXISTS ledger_pkey;',
      'COPY public.t (a, b) FROM stdin;', ...Array.from({ length: 20000 }, (_, i) => `${i}\tcaf\u00e9 ${i}`), '\\.',
      'DROP TABLE IF EXISTS public.service_log_transactions;',
    ];
    const input = path.join(dir, 'in.sql'); const output = path.join(dir, 'out.sql');
    fs.writeFileSync(input, body.join('\n') + '\n');
    const removed = await writeRestorableCopy(input, output);
    expect(removed).toBe(2);
    const expected = body.filter((l) => !isInheritedConstraintDrop(l)).join('\n') + '\n';
    expect(fs.readFileSync(output, 'utf8')).toBe(expected);
  });

  it('keeps a non-UTF-8 byte exactly and handles a last line with no newline', async () => {
    const input = path.join(dir, 'in2.sql'); const output = path.join(dir, 'out2.sql');
    const buf = Buffer.concat([Buffer.from(DROP + '\n'), Buffer.from([0x43, 0x4f, 0x50, 0x59, 0xe9, 0xff, 0x0a]), Buffer.from('last line')]);
    fs.writeFileSync(input, buf);
    expect(await writeRestorableCopy(input, output)).toBe(1);
    expect(fs.readFileSync(output).equals(buf.subarray(DROP.length + 1))).toBe(true);
  });

  it('a line split across two chunks is still recognised', () => {
    const f = new InheritedDropFilter();
    const out: Buffer[] = [];
    f.on('data', (c) => out.push(c));
    const whole = Buffer.from(DROP + '\nkeep me\n');
    f.write(whole.subarray(0, 30)); f.write(whole.subarray(30)); f.end();
    return new Promise<void>((res) => f.on('end', () => { expect(Buffer.concat(out).toString()).toBe('keep me\n'); expect(f.removed).toBe(1); res(); }));
  });
});

describe('ES-1032 a failed restore is not answered as success', () => {
  const ctl = (result: any) => new BackupController({ restoreDatabase: jest.fn().mockResolvedValue(result) } as any, {} as any);
  it('failure -> HTTP 500 with the reason and a code', async () => {
    const err: any = await ctl({ success: false, message: 'Restore failed: x', restoredAt: new Date() }).restoreBackup({ filename: 'a.sql' } as any).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(500);
    expect(err.getResponse()).toMatchObject({ code: 'RESTORE_FAILED', message: 'Restore failed: x' });
  });
  it('success is returned as before', async () => {
    const ok = { success: true, message: 'Database restored successfully', restoredAt: new Date() };
    await expect(ctl(ok).restoreBackup({ filename: 'a.sql' } as any)).resolves.toBe(ok);
  });
});
