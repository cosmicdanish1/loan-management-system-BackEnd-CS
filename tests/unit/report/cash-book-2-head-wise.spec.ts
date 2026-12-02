// Cash Book 1.2 (head-wise): Cash In Hand is the real cash position, the same figure as Cash Book 1.1, Day Book and Consolidation (ES-697).
import { CashBookReportsService } from '../../../src/modules/report/services-v2/cash-book-reports.service';

const mk = (entries: any[], opening: string | null) => {
  const ds: any = { query: jest.fn().mockResolvedValueOnce(entries).mockResolvedValueOnce([{ balance: opening }]) };
  return { svc: new CashBookReportsService(ds), ds };
};

// the 19-Aug-2026 figures of the real database: heads with cash and transfer columns
const ENTRIES = [
  { head_code: 'A1047', head_name: 'EMERGENCY LOAN', receipt_cash: '26775', receipt_transfer: '77234', payment_cash: '8000', payment_transfer: '30000' },
  { head_code: 'I1002', head_name: 'INTT FROM MEMBER', receipt_cash: '1035', receipt_transfer: '3030', payment_cash: '3565', payment_transfer: '0' },
  { head_code: 'I1008', head_name: 'MISC RECEIPTS', receipt_cash: '10', receipt_transfer: '0', payment_cash: '0', payment_transfer: '0' },
  { head_code: 'L1004', head_name: 'COMPULSORY DEPOSIT', receipt_cash: '0', receipt_transfer: '0', payment_cash: '0', payment_transfer: '420441' },
];

describe('CashBookReportsService.getCashBook2Daily', () => {
  it('opening Cash In Hand comes from the ledger (A1001 before the day), not from tblcashbook history', async () => {
    const { svc, ds } = mk(ENTRIES, '-222992.09');
    const r = await svc.getCashBook2Daily('2026-08-19');
    expect(r.openingBalance).toBe(-222992.09);
    expect(r.openingCashInHand).toBe(-222992.09);
    const sql = String(ds.query.mock.calls[1][0]);
    expect(sql).toMatch(/FROM ledger/);
    expect(sql).toMatch(/code = 'A1001'/);
    expect(sql).not.toMatch(/tblcashbook/);
  });

  it('the Cash In Hand column counts cash only and foots: opening + receipts - payments = closing', async () => {
    const { svc } = mk(ENTRIES, '-222992.09');
    const r = await svc.getCashBook2Daily('2026-08-19');
    expect(r.totalReceipts).toBe(27820);   // 26,775 + 1,035 + 10 cash receipts
    expect(r.totalPayments).toBe(11565);   // 8,000 + 3,565 cash payments
    expect(r.closingBalance).toBe(Math.round((r.openingBalance + r.totalReceipts - r.totalPayments) * 100) / 100);
    expect(r.closingCashInHand).toBe(r.closingBalance);
  });

  it('transfers are kept apart: own totals and movement, never added to Cash In Hand', async () => {
    const { svc } = mk(ENTRIES, '0');
    const r = await svc.getCashBook2Daily('2026-08-19');
    expect(r.totalReceiptsTransfer).toBe(80264);
    expect(r.totalPaymentsTransfer).toBe(450441);
    expect(r.totalReceiptsAllModes).toBe(108084);
    expect(r.totalPaymentsAllModes).toBe(462006);
    expect(r.openingTransferBalance).toBe(0);
    expect(r.closingTransferBalance).toBe(80264 - 450441);
    expect(r.openingClearingBalance).toBe(0);
  });

  it('the grid keeps one row per head with the four columns, in the order given', async () => {
    const { svc } = mk(ENTRIES, '0');
    const r = await svc.getCashBook2Daily('2026-08-19');
    expect(r.entries.map(e => [e.headCode, e.receiptCash, e.receiptTransfer, e.paymentCash, e.paymentTransfer])).toEqual([
      ['A1047', 26775, 77234, 8000, 30000], ['I1002', 1035, 3030, 3565, 0], ['I1008', 10, 0, 0, 0], ['L1004', 0, 0, 0, 420441],
    ]);
  });

  it('a day without any row still has the real opening and closes on it', async () => {
    const { svc } = mk([], '1500.5');
    const r = await svc.getCashBook2Daily('2026-08-22');
    expect(r).toMatchObject({ openingBalance: 1500.5, closingBalance: 1500.5, totalReceipts: 0, totalPayments: 0 });
  });

  it('no ledger history at all gives an opening of 0, not NaN', async () => {
    const { svc } = mk([], null);
    const r = await svc.getCashBook2Daily('2026-08-22');
    expect(r.openingBalance).toBe(0);
    expect(Number.isNaN(r.closingBalance)).toBe(false);
  });
});

describe('ES-703: Cash Book 1.2 grid is built from the ledger, not the stored tblcashbook', () => {
  it('reads ledger rows of the day, leaves out Cash-In-Hand and bank heads, splits cash and transfer by mode', async () => {
    const ds: any = { query: jest.fn().mockResolvedValue([]) };
    const svc = new CashBookReportsService(ds);
    await svc.getCashBook2Daily('2025-08-20');
    const sql = String(ds.query.mock.calls[0][0]);
    expect(sql).toMatch(/FROM ledger l/);
    expect(sql).not.toMatch(/FROM tblcashbook/);
    expect(sql).toContain("l.code <> 'A1001'");
    expect(sql).toContain("<> 'CINH'");
    expect(sql).toContain("COALESCE(h.headtype, '') <> 'BANK' OR UPPER(");
    expect(sql).toMatch(/modeofpay, 'C'\)\)\) = 'C'/);
    expect(sql).toMatch(/modeofpay, 'C'\)\)\) <> 'C'/);
  });
});
