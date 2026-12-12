import { BadRequestException } from '@nestjs/common';
import { VoucherService } from '../../../src/modules/transaction/services-v2/voucher.service';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { requireReversalReason } from '../../../src/modules/transaction/transaction-v2.controller';
import { DemandMasterAmountPaise1796947200000 } from '../../../src/migrations/1796947200000-DemandMasterAmountPaise';
import { MemberWingNameToCode1796860800000 } from '../../../src/migrations/1796860800000-MemberWingNameToCode';

describe('ES-822: a rejection carries a reason', () => {
  it('requireReversalReason refuses a blank or short reason and names the action', () => {
    expect(() => requireReversalReason(undefined, 'reject a pending voucher')).toThrow(/reject a pending voucher/);
    expect(() => requireReversalReason('abc', 'reject a pending voucher')).toThrow(BadRequestException);
    expect(requireReversalReason('  wrong head used ', 'reject a pending voucher')).toBe('wrong head used');
  });
});

describe('ES-821: reject locks the voucher and never overwrites a POSTED one', () => {
  it('reads the header FOR UPDATE and updates only while PENDING', async () => {
    const calls: string[] = [];
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/SELECT \* FROM vouchers/.test(sql)) return [{ voucherNumber: 'V1', status: 'PENDING', remarks: '' }];
        if (/jsonb_agg/.test(sql)) return [{ r: [] }];
        return [];
      }),
    };
    const ds: any = { createQueryRunner: () => qr, query: jest.fn(async () => []) };
    const svc = new VoucherService(ds, {} as any, {} as any, {} as any);
    await svc.deleteVoucher('V1', 'clerk', 'wrong head');
    expect(calls.find((s) => /SELECT \* FROM vouchers/.test(s))).toMatch(/FOR UPDATE/);
    expect(calls.find((s) => /UPDATE vouchers SET status = 'REJECTED'/.test(s))).toMatch(/AND status = 'PENDING'/);
  });
});

describe('ES-839 / ES-840: Receipt / Payment rows', () => {
  const mk = (balance = 0) => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM member_master/.test(sql)) return [{ isactive: 'Y' }];
        if (/FROM headmaster/.test(sql)) return [{ code: 'L1004' }, { code: 'A1002' }, { code: 'E1001' }];
        if (/FROM member_balances/.test(sql)) return [{ bal: balance }];
        return [];
      }),
    };
    return new UtilitiesService(ds, {} as any, {} as any);
  };
  it('a member head always gets its own account type, whatever the client sent', async () => {
    const data: any = { memberNo: 5, receiptType: 'receipt', rows: [{ code: 'L1004', accType: 'OTH', amount: 100 }] };
    await mk().assertVoucherInput(data);
    expect(data.rows[0].accType).toBe('CD');
  });
  it('a general voucher (member 0) cannot use a member head', async () => {
    await expect(mk().assertVoucherInput({ receiptType: 'general', rows: [{ code: 'L1004', amount: 100 }] })).rejects.toThrow(/member account/);
  });
  it('a head that is not a member head keeps OTH and is allowed for a general voucher', async () => {
    const data: any = { receiptType: 'general', rows: [{ code: 'E1001', amount: 10 }] };
    await mk().assertVoucherInput(data);
    expect(data.rows[0].accType).toBe('OTH');
  });
  it('ES-841: a payment out of CD can not be more than the member holds', async () => {
    await expect(mk(50).assertVoucherInput({ memberNo: 5, paymentType: 'payment', rows: [{ code: 'L1004', amount: 100 }] })).rejects.toThrow(/holds/);
    await expect(mk(500).assertVoucherInput({ memberNo: 5, paymentType: 'payment', rows: [{ code: 'L1004', amount: 100 }] })).resolves.toBeUndefined();
  });
});

describe('ES-782 / ES-833 migrations are idempotent', () => {
  it('both run a guarded statement only', async () => {
    const q = jest.fn();
    await new DemandMasterAmountPaise1796947200000().up({ query: q } as any);
    expect(q.mock.calls[0][0]).toMatch(/numeric_scale/);
    expect(q.mock.calls[0][0]).toMatch(/numeric\(18,2\)/);
    const q2 = jest.fn();
    await new MemberWingNameToCode1796860800000().up({ query: q2 } as any);
    expect(q2.mock.calls[0][0]).toMatch(/NOT EXISTS/);
  });
});
