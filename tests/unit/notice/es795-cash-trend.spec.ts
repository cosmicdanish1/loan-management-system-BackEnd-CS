import { DashboardSummaryService } from '../../../src/modules/notice/services/dashboard-summary.service';

// ES-795: the dashboard cash trend opens from the same figure as the daily Cash Book (A1001 head opening balance included).
describe('ES-795 dashboard cash trend opening', () => {
  const run = async (rows: any[]) => {
    const ds: any = { query: jest.fn().mockResolvedValue(rows) };
    const out = await new DashboardSummaryService(ds).getCashTrend(2);
    return { out, sql: String(ds.query.mock.calls[0][0]), params: ds.query.mock.calls[0][1] };
  };
  it('uses the shared cash opening, which adds headmaster.op_bal of A1001', async () => {
    const { sql } = await run([]);
    expect(sql).toMatch(/op_bal[\s\S]*headmaster[\s\S]*A1001/);
    expect(sql).toMatch(/\(SELECT first_day FROM span\)::date/);
  });
  it('chains the days from that opening', async () => {
    const { out } = await run([
      { date: '2026-12-15', opening_base: -259155 + 1000, receipts: 500, payments: 200 },
      { date: '2026-12-16', opening_base: -259155 + 1000, receipts: 0, payments: 100 },
    ]);
    expect(out[0]).toMatchObject({ opening: -258155, closing: -257855 });
    expect(out[1]).toMatchObject({ opening: -257855, closing: -257955 });
  });
});
