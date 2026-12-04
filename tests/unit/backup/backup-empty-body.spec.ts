import { BadRequestException } from '@nestjs/common';
import { BackupController } from '../../../src/modules/backup/backup.controller';
import { BackupScheduleService } from '../../../src/modules/admin/services/backup-schedule.service';

// ES-772: empty or nonsensical bodies are refused instead of running.
describe('backup endpoints with an empty or wrong body', () => {
  const svc = () => ({ validateDestination: jest.fn(async () => ({ valid: true, message: 'ok' })), cleanupOldBackups: jest.fn(async () => 2) });

  it('validate-destination needs a folder', async () => {
    const s = svc(); const c = new BackupController(s as any);
    for (const body of [undefined, {}, { destinationPath: '' }, { destinationPath: '   ' }, { destinationPath: 5 }]) {
      await expect(c.validateDestination(body as any)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(s.validateDestination).not.toHaveBeenCalled();
    await expect(c.validateDestination({ destinationPath: 'C:\Backups' })).resolves.toEqual({ valid: true, message: 'ok' });
  });

  it('cleanup: no body still uses the configured defaults, but a bad retention is refused', async () => {
    const s = svc(); const c = new BackupController(s as any);
    await expect(c.cleanupOldBackups({})).resolves.toMatchObject({ deletedCount: 2 });
    expect(s.cleanupOldBackups).toHaveBeenCalledWith(undefined, undefined);
    s.cleanupOldBackups.mockClear();
    for (const bad of [-5, 0, 1.5, 99999, '30' as any, null as any]) {
      await expect(c.cleanupOldBackups({ retentionDays: bad })).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(c.cleanupOldBackups({ backupPath: '  ' })).rejects.toBeInstanceOf(BadRequestException);
    expect(s.cleanupOldBackups).not.toHaveBeenCalled();
    await expect(c.cleanupOldBackups({ retentionDays: 30 })).resolves.toMatchObject({ deletedCount: 2 });
  });

  it('automatic backup settings: an empty body is refused and nothing is written', async () => {
    const service = new BackupScheduleService({ query: jest.fn() } as any, {} as any);
    const write = jest.spyOn(service as any, 'write').mockResolvedValue(undefined);
    for (const body of [undefined, {}, { other: 1 }]) {
      await expect(service.updateSettings(body, 'admin')).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(write).not.toHaveBeenCalled();
  });
});

// Same checks over real HTTP (controller + Nest exception filter), the way a client sees them.
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';

describe('backup endpoints over HTTP with an empty body', () => {
  let app: INestApplication;
  const service = { validateDestination: jest.fn(async () => ({ valid: true, message: 'ok' })), cleanupOldBackups: jest.fn(async () => 0) };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [BackupController], providers: [{ provide: (require('../../../src/modules/backup/backup.service') as any).BackupService, useValue: service }] }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => { await app.close(); });

  it('POST /backup/validate-destination {} -> 400', async () => {
    const res = await request(app.getHttpServer()).post('/backup/validate-destination').send({});
    console.log('validate-destination {} ->', res.status, JSON.stringify(res.body));
    expect(res.status).toBe(400);
  });
  it('POST /backup/cleanup {retentionDays:-5} -> 400, {} -> 200', async () => {
    const bad = await request(app.getHttpServer()).post('/backup/cleanup').send({ retentionDays: -5 });
    const ok = await request(app.getHttpServer()).post('/backup/cleanup').send({});
    console.log('cleanup {-5} ->', bad.status, JSON.stringify(bad.body), '| cleanup {} ->', ok.status);
    expect(bad.status).toBe(400);
    expect(ok.status).toBe(200);
  });
});
