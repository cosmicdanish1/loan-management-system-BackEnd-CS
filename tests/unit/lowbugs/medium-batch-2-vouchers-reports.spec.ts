import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { FinancialSummaryDto } from '../../../src/modules/report/dto/financial-summary.dto';
import { CashBookReportsService } from '../../../src/modules/report/services-v2/cash-book-reports.service';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { CompulsoryDepositService } from '../../../src/modules/transaction/services-v2/compulsory-deposit.service';
import { CertificateTemplateService } from '../../../src/modules/admin/services/certificate-template.service';

// ES-840/841/860/861/862 voucher input, ES-842 bulk CD, ES-929 bank ledger page, ES-931 flags, ES-950 member filter,
// ES-928 template create.

const voucherSvc = (o: { isactive?: string; ledgerHas?: boolean } = {}) => {
  const ds: any = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('FROM member_master WHERE mbno')) return [{ isactive: o.isactive ?? 'Y' }];
      if (sql.includes('FROM transactions WHERE receipt_vchr_no')) return o.ledgerHas ? [{ 1: 1 }] : [];
      if (sql.includes('FROM vouchers WHERE "voucherNumber"')) return [];
      if (sql.includes("LIKE '%BANK%'")) return [{ 1: 1 }];
      if (sql.includes('FROM headmaster WHERE TRIM(code) = ANY')) return [{ code: 'A1023' }, { code: 'A1001' }];
      return [];
    }),
  };
  return new UtilitiesService(ds, {} as any, {} as any);
};
const good = (over: any = {}) => ({
  memberNo: 5, voucherNo: '', transDate: '2026-11-01', modeOfPay: 'C', bankCode: 'A1001', receiptType: 'receipt', narration: 'x', cheqNo: '',
  rows: [{ code: 'A1023', accType: 'OTH', amount: 100 }], ...over,
});

describe('assertVoucherInput', () => {
  it('accepts a normal receipt', async () => { await expect(voucherSvc().assertVoucherInput(good())).resolves.toBeUndefined(); });
  it('ES-862 refuses a cheque number over 10 characters and an out-of-range or invalid cheque date', async () => {
    await expect(voucherSvc().assertVoucherInput(good({ cheqNo: '12345678901' }))).rejects.toThrow(/at most 10/);
    await expect(voucherSvc().assertVoucherInput(good({ cheqDate: '5000-01-01' }))).rejects.toThrow(/out of range/);
    await expect(voucherSvc().assertVoucherInput(good({ cheqDate: 'not-a-date' }))).rejects.toThrow(/not a valid date/);
  });
  it('ES-860 a bank voucher must name the bank account', async () => {
    await expect(voucherSvc().assertVoucherInput(good({ modeOfPay: 'B', bankCode: '', cheqNo: '1' }))).rejects.toThrow(/bank account/);
  });
  it('ES-861 a manual voucher number already in the ledger is refused', async () => {
    await expect(voucherSvc({ ledgerHas: true }).assertVoucherInput(good({ voucherNo: 'OLD1' }))).rejects.toThrow(/already exists/);
  });
  it('ES-841 an inactive member is refused', async () => {
    await expect(voucherSvc({ isactive: 'N' }).assertVoucherInput(good())).rejects.toThrow(/inactive/);
  });
  it('ES-840 Cash in Hand can not be a row', async () => {
    await expect(voucherSvc().assertVoucherInput(good({ rows: [{ code: 'A1001', amount: 5 }] }))).rejects.toThrow(/Cash in Hand/);
  });
});

describe('ES-931 FinancialSummaryDto flags', () => {
  it('"false" stays false, "true" is true', () => {
    const d: any = plainToInstance(FinancialSummaryDto, { fromDate: '2026-04-01', toDate: '2027-03-31', includeOpBal: 'false', hideZeroClosing: 'true', hideZeroTrans: false });
    expect(d.includeOpBal).toBe(false);
    expect(d.hideZeroClosing).toBe(true);
    expect(d.hideZeroTrans).toBe(false);
  });
});

describe('ES-929 bank ledger later page', () => {
  it('starts from the balance after the skipped rows', async () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('SELECT head_name')) return [{ head_name: 'BANK' }];
        if (sql.includes('SELECT COUNT(*)')) return [{ count: '5' }];
        if (sql.includes('LIMIT $4')) return [{ net: '1000' }];
        if (sql.includes('trans_date::date < $2::date')) return [{ balance: '500' }];
        return [{ trans_date: '2026-11-02', voucher_no: 'V', narration: '', trans_type: 'CR', amount: '100' }];
      }),
    };
    const r: any = await new CashBookReportsService(ds).getBankDetailLedger({ bank_head_code: 'A1008', from_date: '2026-11-01', to_date: '2026-11-30', limit: 1, offset: 2 });
    expect(r.openingBalance).toBe(500);
    // 500 opening + 1000 net of the two skipped rows, then this row
    const row = r.transactions[0];
    expect(row.balance).toBe(1500 + (row.debit - row.credit));
    expect(ds.query.mock.calls.some((c: any[]) => String(c[0]).includes('LIMIT $4'))).toBe(true);
  });
});

describe('ES-950 new loan disbursed member filter', () => {
  it('adds the member number to the query and rejects a non-number', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => (sql.includes('COUNT(*)') ? [{ count: '0' }] : [])) };
    const svc = new LoanReportsService(ds, {} as any);
    await svc.getNewLoanDisbursed({ fromDate: '2026-01-01', toDate: '2026-12-31', memberNo: '123' });
    expect(ds.query.mock.calls[0][0]).toContain('loan.mbno::numeric = $3::numeric');
    expect(ds.query.mock.calls[0][1]).toContain('123');
    await expect(svc.getNewLoanDisbursed({ fromDate: '2026-01-01', toDate: '2026-12-31', memberNo: "1' OR 1=1" })).rejects.toThrow(/member number/);
  });
});

describe('ES-842 bulk compulsory deposit checks', () => {
  const run = (dto: any) => {
    const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), rollbackTransaction: jest.fn(), commitTransaction: jest.fn(), release: jest.fn(), query: jest.fn(async () => []) };
    const ds: any = { createQueryRunner: () => qr, query: jest.fn(async () => []) };
    const svc: any = new CompulsoryDepositService(ds, {} as any);
    return svc.postCDInterestAction(dto, 'tester', 'interest');
  };
  it('refuses more than 2 decimals', async () => {
    await expect(run({ incomeHeadCode: 'E1', totalAmount: 0.012, distributions: [{ memberNo: 1, postAmount: 0.012 }] })).rejects.toThrow(/2 decimal/);
  });
});

describe('ES-928 template create reads inside the transaction', () => {
  it('returns the new template using the transaction manager', async () => {
    const manager: any = {
      update: jest.fn(), create: jest.fn((_e: any, o: any) => o), save: jest.fn(async (o: any) => (Array.isArray(o) ? o : { ...o, id: 9 })),
      getRepository: jest.fn(() => ({ findOne: jest.fn(async () => ({ id: 9, fields: [] })) })),
    };
    const ds: any = { transaction: async (fn: any) => fn(manager) };
    const repo: any = { findOne: jest.fn(async () => null) }; // outside the transaction the row is not visible
    const svc = new CertificateTemplateService(repo, {} as any, ds);
    await expect(svc.create({ templateName: 'T', accountType: 'SB', isDefault: false, fields: [] } as any)).resolves.toMatchObject({ id: 9 });
  });
});
