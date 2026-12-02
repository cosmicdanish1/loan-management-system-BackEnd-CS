// The cash opening of every daily report = the head's own opening balance + the ledger before the date (as the legacy history).
import { cashOpeningSql } from '../../../src/modules/report/services-v2/ledger-types';
import { CashBookReportsService } from '../../../src/modules/report/services-v2/cash-book-reports.service';
import { DayBookService } from '../../../src/modules/daybook/daybook.service';
import { ConsolidationService } from '../../../src/modules/consolidation/consolidation.service';

describe('cashOpeningSql', () => {
  it('adds the Cash-In-Hand head opening balance to the ledger debits minus credits before the date', () => {
    const sql = cashOpeningSql();
    expect(sql).toMatch(/FROM headmaster WHERE code = 'A1001'/);
    expect(sql).toMatch(/op_bal/);
    expect(sql).toMatch(/trans_date::date < \$1::date AND code = 'A1001'/);
    expect(sql).toContain("IN ('DR', 'P')");
    expect(sql).toContain("IN ('CR', 'R')");
  });

  it('a day with no ledger row before it still has the head opening balance (sums are COALESCEd)', () => {
    expect(cashOpeningSql()).toMatch(/COALESCE\(SUM\(CASE WHEN trans_type IN \('DR', 'P'\)/);
    expect(cashOpeningSql()).toMatch(/COALESCE\(SUM\(CASE WHEN trans_type IN \('CR', 'R'\)/);
  });

  it('the date parameter can be changed', () => {
    expect(cashOpeningSql('$2')).toContain('trans_date::date < $2::date');
  });
});

describe('every daily report starts from the same cash opening query', () => {
  it('Cash Book 1.1 and 1.2', async () => {
    const ds: any = { query: jest.fn().mockResolvedValue([]) };
    const svc = new CashBookReportsService(ds);
    await svc.getCashBookDaily('2026-08-19').catch(() => undefined);
    await svc.getCashBook2Daily('2026-08-19').catch(() => undefined);
    const withOpening = ds.query.mock.calls.filter((c: any[]) => /op_bal/.test(String(c[0])));
    expect(withOpening).toHaveLength(2);
  });

  it('Day Book 1.3', async () => {
    const ledger: any = { query: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([{ balance: '1', cash_in: '0', cash_out: '0' }]) };
    const svc = new DayBookService({} as any, ledger, {} as any, {} as any);
    await svc.getDayBookGroupedReport({ date: '2026-08-19' });
    expect(ledger.query.mock.calls.some((c: any[]) => /op_bal/.test(String(c[0])))).toBe(true);
  });

  it('Consolidation 1.5', async () => {
    const tx: any = { query: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([{ balance: '1', cash_in: '0', cash_out: '0' }]) };
    const headOrder: any = { sortByHeadOrder: jest.fn(async (l: any[]) => l) };
    const svc = new ConsolidationService(tx, {} as any, headOrder);
    await svc.getConsolidationReport({ date: '2026-08-19' } as any);
    expect(tx.query.mock.calls.some((c: any[]) => /op_bal/.test(String(c[0])))).toBe(true);
  });
});
