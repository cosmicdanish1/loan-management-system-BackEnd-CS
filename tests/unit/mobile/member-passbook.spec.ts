import { toPassbook } from '../../../src/modules/mobile/data/member-passbook';

const row = (date: string, code: string, debit: number, credit: number, more: any = {}) =>
  ({ date: new Date(date), code, accountHead: code === 'A001' ? 'Unknown Head' : `HEAD ${code}`, debit, credit, ...more });

describe('member passbook (ES-915)', () => {
  const book = toPassbook({
    openingByCode: { L1001: 1000, A1002: -90000, L1002: 250 },
    entries: [
      row('2026-05-02', 'L1004', 0, 500),
      row('2026-05-01', 'L1004', 0, 2000),
      row('2026-06-01', 'L1004', 300, 0),
      row('2026-05-01', 'A1001', 2000, 0),
      row('2026-05-01', 'I1002', 0, 900),
      row('2026-05-01', 'A1002', 0, 5000, { balance: -85000 }),
      row('2026-05-03', 'A001', 0, 10),
    ],
  });
  const account = (head: string) => book.accounts.find((a) => a.head === head);

  it('leaves out cash, income and other sides of a voucher', () => {
    expect(book.entries.map((e) => e.code).sort()).toEqual(['A001', 'A1002', 'L1004', 'L1004', 'L1004']);
  });
  it('gives every row a running balance, in date order', () => {
    expect(book.entries.filter((e) => e.code === 'L1004').map((e) => e.balance)).toEqual([2000, 2500, 2200]);
    expect(account('HEAD L1004')).toEqual({ head: 'HEAD L1004', opening: 0, debit: 300, credit: 2500, closing: 2200 });
  });
  it('shows a loan as money owed', () => {
    expect(account('HEAD A1002')).toMatchObject({ opening: 90000, closing: 85000 });
  });
  it('gives two loan rows of one day their own balances, and no minus zero', () => {
    const b = toPassbook({ openingByCode: {}, entries: [row('2026-05-01', 'A1047', 20000, 0, { balance: -25000 }), row('2026-05-01', 'A1047', 5000, 0, { balance: -25000 })] });
    expect(b.entries.map((e) => e.balance)).toEqual([20000, 25000]);
    expect(Object.is(b.accounts[0].opening, 0)).toBe(true);
  });
  it('keeps a deposit that did not move, and names an unnamed head', () => {
    expect(account('SHARE VALUE')).toMatchObject({ opening: 1000, closing: 1000 });
    expect(account('SAVINGS')).toMatchObject({ closing: 10 });
  });
  it('totals only the member accounts', () => {
    expect([book.totalDebit, book.totalCredit]).toEqual([300, 7510]);
  });
});
