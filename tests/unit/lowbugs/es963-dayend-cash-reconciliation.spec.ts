import { reconcileCash, DayEndService } from '../../../src/modules/admin/services/day-end.service';

const fig = (o: number, r: number, p: number) => ({ opening: o, receipts: r, payments: p, closing: o + r - p });

describe('ES-963 reconcileCash', () => {
  it('is balanced only when opening, receipts and payments agree', () => {
    const r = reconcileCash(fig(100, 50, 20), fig(100, 50, 20));
    expect(r.balanced).toBe(true);
    expect(r.difference).toEqual({ opening: 0, receipts: 0, payments: 0, closing: 0 });
  });
  it.each([
    ['opening', fig(101, 50, 20)],
    ['receipts', fig(100, 51, 20)],
    ['payments', fig(100, 50, 21)],
  ])('is not balanced when %s differs, and shows the difference', (k, book) => {
    const r = reconcileCash(fig(100, 50, 20), book);
    expect(r.balanced).toBe(false);
    expect(Math.abs((r.difference as any)[k as string])).toBe(1);
  });
  it('ignores sub-paisa noise', () => {
    expect(reconcileCash(fig(100, 50, 20), fig(100.004, 50, 20)).balanced).toBe(true);
  });
});

describe('ES-963 day-end summary carries both sources', () => {
  it('reads the ledger A1001 head and the cash book and returns a reconciliation', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/FROM getworkingdate/.test(sql) && /dayend_flag = 'N'/.test(sql)) return [{ working_date: '2026-08-26', d: '2026-08-26', payment_voucher: 0, receipt_voucher: 0, journal_voucher: 0, dayend_flag: 'N' }];
      if (/FROM getworkingdate/.test(sql)) return [];
      if (/FROM ledger WHERE code = 'A1001' AND trans_date::date = \$1/.test(sql)) return [{ receipts: '80117.49', payments: '1130287.01' }];
      if (/FROM ledger/.test(sql) && /A1001/.test(sql)) return [{ balance: '1000' }];
      if (/FROM tblcashbook WHERE trans_date::date < /.test(sql)) return [{ balance: '1000' }];
      if (/FROM tblcashbook WHERE trans_date::date = /.test(sql) && /rcash,0\)\), 0\) AS receipts/.test(sql)) return [{ receipts: '78955.16', payments: '1130287.01' }];
      return [{ balance: '0', total: '0' }];
    });
    const svc = new DayEndService({ findOne: jest.fn(async () => null), count: jest.fn() } as any, {} as any, {} as any, {} as any, { query: q } as any, {} as any);
    const out = await (svc as any).getCurrentDayEndSummary();
    expect(out.reconciliation.ledger.receipts).toBe(80117.49);
    expect(out.reconciliation.cashBook.receipts).toBe(78955.16);
    expect(out.reconciliation.difference.receipts).toBe(1162.33);
    expect(out.reconciliation.balanced).toBe(false);
  });
});
