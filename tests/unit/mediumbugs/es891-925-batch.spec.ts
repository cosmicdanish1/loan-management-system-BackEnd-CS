import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { MobileThrottlerGuard, versionBelow } from '../../../src/modules/mobile/security/mobile-throttler.guard';
import { BalanceService } from '../../../src/modules/utility/services/balance.service';
import { SignatureService } from '../../../src/modules/member/services-v2/signature.service';
import { photoUploadConfig } from '../../../src/modules/member/config/multer.config';
import { ClientLogsController } from '../../../src/modules/client-logs/client-logs.controller';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ctx = (req: any): ExecutionContext => ({ switchToHttp: () => ({ getRequest: () => req }) } as any);

describe('ES-913 / ES-908 mobile guard', () => {
  const make = (blocked: (ip: any, dev: any) => boolean, status?: any) => {
    const g: any = new MobileThrottlerGuard({ throttlers: [] } as any, {} as any, {} as any, { isBlocked: async (ip: any, dev: any) => blocked(ip, dev) } as any, status);
    // skip the real throttling in these unit tests
    Object.getPrototypeOf(MobileThrottlerGuard.prototype).canActivate = async () => true;
    return g as MobileThrottlerGuard;
  };
  it('compares versions numerically', () => {
    expect(versionBelow('0.0.1', '0.1.0')).toBe(true);
    expect(versionBelow('1.10.0', '1.9.0')).toBe(false);
    expect(versionBelow('1.2', '1.2.0')).toBe(false);
  });
  it('ES-908 blocks a device id sent only in the body', async () => {
    const g = make((_ip, dev) => dev === 'bad');
    await expect(g.canActivate(ctx({ ip: '1.1.1.1', headers: {}, body: { deviceId: 'bad' }, originalUrl: '/api/v1/mobile/auth/login' }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(g.canActivate(ctx({ ip: '1.1.1.1', headers: {}, body: { deviceId: 'ok' }, originalUrl: '/api/v1/mobile/auth/login' }))).resolves.toBe(true);
  });
  it('ES-913 refuses data routes in maintenance and old versions, but not /mobile/status', async () => {
    const st = { getStatus: async () => ({ maintenance: { enabled: true, message: 'down' }, app: {} }) };
    const g = make(() => false, st);
    await expect(g.canActivate(ctx({ headers: {}, originalUrl: '/api/v1/mobile/home' }))).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(g.canActivate(ctx({ headers: {}, originalUrl: '/api/v1/mobile/status' }))).resolves.toBe(true);
    const st2 = { getStatus: async () => ({ maintenance: { enabled: false }, app: { android: { minSupportedVersion: '0.1.0' } } }) };
    const g2 = make(() => false, st2);
    await expect(g2.canActivate(ctx({ headers: { 'x-platform': 'android', 'x-app-version': '0.0.1' }, originalUrl: '/api/v1/mobile/home' }))).rejects.toMatchObject({ status: 426 });
    await expect(g2.canActivate(ctx({ headers: { 'x-platform': 'android', 'x-app-version': '0.2.0' }, originalUrl: '/api/v1/mobile/home' }))).resolves.toBe(true);
  });
});

describe('ES-920 utilities statement treats R as a credit', () => {
  it('opening query and running balance use CR and R as credit', async () => {
    const calls: string[] = [];
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/FROM member_master/.test(sql)) return [{ mbno: '1', name: 'A', shares: 0, compulsory_deposit: 0, rd_amt: 0 }];
        if (/GROUP BY code/.test(sql)) return [];
        if (/FROM headmaster/.test(sql)) return [];
        if (/COALESCE\(SUM\(CASE WHEN trans_type/.test(sql)) return [{ balance: 0 }];
        return [
          { trans_no: '1', code: 'L1004', trans_date: new Date(), trans_type: 'R', trans_amt: 500, receipt_vchr_no: 'D1', narration: '' },
          { trans_no: '2', code: 'A1002', trans_date: new Date(), trans_type: 'P', trans_amt: 200, receipt_vchr_no: 'P1', narration: '' },
        ];
      }),
    };
    const svc = new BalanceService(ds);
    const r: any = await svc.generateAccountStatement({ memberId: 1, fromDate: '2026-01-01', toDate: '2026-12-01' } as any);
    expect(calls.some((c) => c.includes("trans_type IN ('CR', 'R')"))).toBe(true);
    expect(r.transactions[0].creditAmount).toBe(500);
    expect(r.transactions[1].debitAmount).toBe(200);
    expect(r.transactions[0].headCode).toBe('L1004');
    expect(r.heads.find((h: any) => h.headCode === 'L1004').closingBalance).toBe(500);
    expect(r.heads.find((h: any) => h.headCode === 'A1002').closingBalance).toBe(-200);
  });
});

describe('ES-925 photo upload', () => {
  it('multer refuses an unknown type before any folder is made', (done) => {
    const dest: any = (photoUploadConfig.storage as any).getDestination;
    dest({ params: { type: 'zzhunt' } }, {}, (err: any) => {
      expect(err).toBeTruthy();
      expect(fs.existsSync('./uploads/photos/zzhunt')).toBe(false);
      done();
    });
  });
  it('the service removes the stored file when the type is unknown', async () => {
    const f = path.join(os.tmpdir(), `es925-${Date.now()}.png`);
    fs.writeFileSync(f, 'x');
    const svc: any = new (SignatureService as any)({ query: jest.fn() });
    await expect(svc.uploadPhotoMaster('1', f, 'zzhunt')).rejects.toThrow('Unknown photo type');
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe('ES-912 client-logs caps', () => {
  it('refuses a batch of more than 100 entries', async () => {
    const dto: any = plainToInstance((ClientLogsController as any).prototype.receiveClientLogs ? Object : Object, {});
    expect(dto).toBeDefined();
    const meta = Reflect.getMetadata('design:paramtypes', ClientLogsController.prototype, 'receiveClientLogs');
    const Batch = meta[0];
    const entries = Array.from({ length: 101 }, () => ({ level: 'info', route: '/x', message: 'm', timestamp: 't' }));
    const errs = await validate(plainToInstance(Batch, { hostname: 'h', entries }) as any);
    expect(errs.length).toBeGreaterThan(0);
    const ok = await validate(plainToInstance(Batch, { hostname: 'h', entries: entries.slice(0, 100) }) as any);
    expect(ok.length).toBe(0);
  });
});

import { AuditLogService } from '../../../src/common/logging/audit.service';
describe('ES-910 audit log', () => {
  it('static record() reaches the service log and never throws', () => {
    const record = jest.fn();
    const svc = new AuditLogService({ record } as any);
    AuditLogService.record('LOGIN', 'alice', 'Signed in');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ service: 'auth', action: 'LOGIN' }));
    (svc as any).serviceLog.record = () => { throw new Error('db down'); };
    expect(() => AuditLogService.record('VOUCHER_PASSED', 'bob', 'x')).not.toThrow();
  });
});

describe('ES-921 all-accounts statement is split by head', () => {
  const mk = () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM member_master/.test(sql)) return [{ mbno: '1', name: 'A', shares: 0, compulsory_deposit: 0, rd_amt: 0 }];
        if (/GROUP BY code/.test(sql)) return [{ code: 'L1001', balance: 1000 }, { code: 'L1004', balance: 500 }];
        if (/FROM headmaster/.test(sql)) return [{ code: 'L1001', head_name: 'SHARE' }, { code: 'L1004', head_name: 'CD' }, { code: 'A1002', head_name: 'REGULAR LOAN' }];
        return [
          { trans_no: '1', code: 'A1002', trans_date: new Date(), trans_type: 'DR', trans_amt: 100000, receipt_vchr_no: 'V1', narration: 'loan' },
          { trans_no: '2', code: 'L1001', trans_date: new Date(), trans_type: 'CR', trans_amt: 200, receipt_vchr_no: 'V2', narration: 'share' },
          { trans_no: '3', code: 'L1004', trans_date: new Date(), trans_type: 'CR', trans_amt: 300, receipt_vchr_no: 'V3', narration: 'cd' },
          { trans_no: '4', code: 'L1004', trans_date: new Date(), trans_type: 'R', trans_amt: 50, receipt_vchr_no: 'V4', narration: 'cd2' },
        ];
      }),
    };
    return new BalanceService(ds);
  };
  it('each head has its own opening, running balance and totals; no balance runs across heads', async () => {
    const r: any = await mk().generateAccountStatement({ memberId: 1, fromDate: '2026-01-01', toDate: '2026-12-01' } as any);
    const by = Object.fromEntries(r.heads.map((h: any) => [h.headCode, h]));
    expect(by.L1001).toMatchObject({ headName: 'SHARE', openingBalance: 1000, closingBalance: 1200, totalCredits: 200, totalDebits: 0 });
    expect(by.L1004).toMatchObject({ openingBalance: 500, closingBalance: 850, totalCredits: 350 });
    expect(by.L1004.transactions.map((t: any) => t.balance)).toEqual([800, 850]);
    expect(by.A1002).toMatchObject({ openingBalance: 0, closingBalance: -100000, totalDebits: 100000 });
    expect(r.account.openingBalance).toBe(0);
    expect(r.transactions.find((t: any) => t.transactionNumber === '2').balance).toBe(1200);
  });
});
