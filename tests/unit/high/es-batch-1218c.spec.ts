import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertUploadedContent, detectFileType } from '../../../src/modules/member/config/file-signature';
import { LoanReagreementController } from '../../../src/modules/loan/loan-reagreement.controller';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';

const tmp = (bytes: Buffer) => { const p = path.join(os.tmpdir(), `es1113-${Date.now()}-${Math.random().toString(36).slice(2)}`); fs.writeFileSync(p, bytes); return p; };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('ES-1113 upload content check', () => {
  it('detects PNG, JPEG, PDF and nothing else', () => {
    expect(detectFileType(PNG)).toBe('png');
    expect(detectFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(detectFileType(Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(detectFileType(Buffer.from('<html><body>'))).toBeNull();
    expect(detectFileType(Buffer.from('MZ\x90\x00'))).toBeNull();
  });
  it('keeps a real image, refuses and deletes an HTML file sent as a PNG', () => {
    const good = tmp(PNG);
    expect(() => assertUploadedContent({ path: good }, 'image')).not.toThrow();
    expect(fs.existsSync(good)).toBe(true);
    const bad = tmp(Buffer.from('<html><script>alert(1)</script></html>'));
    expect(() => assertUploadedContent({ path: bad }, 'image')).toThrow(BadRequestException);
    expect(fs.existsSync(bad)).toBe(false);
    fs.unlinkSync(good);
  });
  it('a PDF is fine for a document but not for a photo', () => {
    const pdf = tmp(Buffer.from('%PDF-1.4 rest'));
    expect(() => assertUploadedContent({ path: pdf }, 'document')).not.toThrow();
    expect(() => assertUploadedContent({ path: pdf }, 'image')).toThrow(BadRequestException);
    expect(fs.existsSync(pdf)).toBe(false);
    fs.existsSync(pdf) || void 0;
  });
});

describe('ES-1133 re-agreement cancel needs pass authority', () => {
  it('cancel carries the RequirePassAuthority metadata', () => {
    const keys = Reflect.getMetadataKeys(LoanReagreementController.prototype.cancel);
    expect(keys).toContain('requirePassAuthority');
  });
});

describe('ES-1137 refused re-sanction leaves no history', () => {
  it('the exposure check runs before the history row is written', async () => {
    const calls: string[] = [];
    const before = { loancaseno: '55', mbno: '5', loantype: 'RLN', flg_sanctioned: 'Y', sanctioned_amt: 100, sanctioned_date: '2026-01-01', no_of_instal: 10, rate: 12, penalrate: 15, rate_override_reason: null, app_date: '2026-01-01', applied_amt: 1000, flg_paid: 'N' };
    const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: jest.fn(async (sql: string) => { calls.push(sql); return []; }) };
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/FROM loan_pending/.test(sql)) return [before];
        if (/FROM vouchers/.test(sql)) return [];
        return [];
      }),
      createQueryRunner: () => qr,
    };
    const elig: any = { assertWithinExposureLimit: jest.fn().mockRejectedValue(new BadRequestException('exposure')) };
    const svc: any = new (LoanSanctionService as any)(ds, { isReagreementCase: jest.fn().mockResolvedValue(false) }, undefined, elig);
    await expect(svc.updateLoanSanction('55', { sanctionedAmount: 500, noOfInstallments: 10 }, 'tester')).rejects.toThrow(/exposure/);
    expect(elig.assertWithinExposureLimit).toHaveBeenCalledTimes(1);
    expect(calls.filter(s => /INSERT INTO loan_sanction_history/.test(s))).toHaveLength(0);
  });
});

import { VoucherService } from '../../../src/modules/transaction/services-v2/voucher.service';
import { SearchService } from '../../../src/modules/search/search.service';

describe('ES-1135 voucher on a closed day is refused at create', () => {
  it('createVoucher checks the voucher date against closed days before writing anything', async () => {
    const calls: string[] = [];
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => { calls.push(sql); if (/FROM getworkingdate/.test(sql)) return [{ x: 1 }]; return []; }),
    };
    const ds: any = { createQueryRunner: () => qr };
    const svc: any = new (VoucherService as any)(ds, {}, {}, {});
    await expect(svc.createVoucher({
      voucherType: 'PAYMENT', voucherDate: '2020-01-17', paymentMethod: 'CASH', remarks: '', createdBy: 'tester',
      transactions: [{ code: 'E1001', amount: 10 }],
    })).rejects.toThrow(/closed/);
    expect(calls.filter(s => /INSERT INTO/.test(s))).toHaveLength(0);
  });
});

describe('ES-1144 global search failure is logged', () => {
  it('a failing FD account query is logged as a warning and the search still answers', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => { if (/fd\.fdno/.test(sql)) throw new Error('column fd.fdno does not exist'); return []; }) };
    const svc: any = new (SearchService as any)(ds);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await svc.globalSearch('123', 'all', 5);
    expect(warn.mock.calls.some(c => /FD account search was skipped/.test(String(c[0])))).toBe(true);
  });
});
