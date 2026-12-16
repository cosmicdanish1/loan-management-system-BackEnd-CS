// ES-850: the re-agreement receipt (NR interest + penalty) is balanced: DR Cash In Hand / the bank head, CR the interest head
import { LoanReagreementService } from '../../../src/modules/loan/services-v2/reagreement/loan-reagreement.service';

const run = async (remarks: string, bankName: string | null, banks: string[] = ['A1008']) => {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const qr: any = {
    query: jest.fn(async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      if (/FROM headmaster\s+WHERE TRIM\(code\)/.test(sql)) return banks.includes(String(params?.[0])) ? [{ x: 1 }] : [];
      if (/SELECT pflag FROM headmaster/.test(sql)) return [{ pflag: /A10|A1008/.test(String(params?.[0])) ? 'A' : 'I' }];
      if (/INSERT INTO loan_master/.test(sql)) throw new Error('STOP-AFTER-RECEIPT');
      return [];
    }),
  };
  const svc: any = Object.create(LoanReagreementService.prototype);
  const ra = { id: 1, status: 'VOUCHERED', voucher_no: 'V9', mbno: 7, old_loancaseno: 'C1', new_loancaseno: 'C2', loantype: 'RLN', reagreement_no: 'RA1',
    new_installment_count: 12, new_rate: 10, application_date_s: '2026-12-01' };
  const quote: any = { valid: true, errors: [], collect: { total: 150, nrInterest: 100, penalty: 50 },
    position: { outstandingPrincipal: 1000 }, neu: { monthlyInstallment: 1 }, old: {} };
  svc.getRowById = jest.fn(async () => ra); svc.getRowByVoucher = jest.fn(async () => ra);
  svc.loadOldLoan = jest.fn(async () => ({ balance: 1000, consolidated_into_loancaseno: null }));
  svc.computeQuote = jest.fn(async () => ({ quote, calc: {} }));
  svc.assertSameFigures = jest.fn();
  svc.nextId = jest.fn(async () => 100);
  const details = [{ trans_amt: '100', code: 'I1013', narration: 'NR' }, { trans_amt: '50', code: 'I1013', narration: 'Pen' }];
  const header = { voucherDate: '2026-12-01', remarks, bankName, chequeNumber: null };
  await expect(svc.passInTransaction(qr, 'V9', header, details, 'user')).rejects.toThrow('STOP-AFTER-RECEIPT');
  return calls.filter((c) => /INSERT INTO ledger/.test(c.sql)).map((c) => c.params as any[]);
};

describe('ES-850 re-agreement receipt posts a balancing cash / bank leg', () => {
  it('cash: CR interest head 100 + 50, DR A1001 (CINH) 150', async () => {
    const led = await run('REAGREEMENT:1|PAY_MODE:CASH', null);
    expect(led).toHaveLength(3);
    expect(led.slice(0, 2).map((p) => [p[2], p[3], p[6]])).toEqual([['CR', 'I1013', 100], ['CR', 'I1013', 50]]);
    const dr = led[2];
    expect([dr[2], dr[3], dr[4], dr[5]]).toEqual(['DR', 'A1001', 'CINH', 150]);
  });
  it('bank: the debit goes to the bank head the voucher was raised with', async () => {
    const led = await run('REAGREEMENT:1|PAY_MODE:BANK', 'A1008');
    const dr = led[2];
    expect([dr[2], dr[3], dr[4], dr[5]]).toEqual(['DR', 'A1008', 'BANK', 150]);
  });
  it('bank with a head that is not a bank account is refused at Pass', async () => {
    await expect(run('REAGREEMENT:1|PAY_MODE:BANK', 'E1001')).rejects.toThrow(/not a bank account head/);
  });
});
