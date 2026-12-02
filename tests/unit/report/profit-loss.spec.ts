import { BadRequestException } from '@nestjs/common';
import { FinancialStatementsService } from '../../../src/modules/report/services-v2/financial-statements.service';

const svc = (rows: any[]) => {
  const ds: any = { query: jest.fn().mockResolvedValue(rows) };
  return { service: new FinancialStatementsService(ds), ds };
};
const row = (code: string, name: string, debit: number, credit: number, moved = true) => ({ head_code: code, head_name: name, debit: String(debit), credit: String(credit), has_movement: moved });

describe('Profit & Loss', () => {
  it('income = credit - debit, expense = debit - credit, surplus = income - expense', async () => {
    const { service } = svc([
      row('I1002', 'INTT FROM MEMBER', 100, 5100),
      row('I1008', 'MISC RECEIPTS', 0, 55),
      row('E1013', 'LEGAL EXP', 1100, 0),
      row('E1014', 'RENT & ELECT. EXP', 7320, 20),
    ]);
    const r: any = await service.getProfitLoss('2026-04-01', '2026-11-14');
    expect(r.data.income.map((x: any) => [x.headCode, x.amount])).toEqual([['I1002', 5000], ['I1008', 55]]);
    expect(r.data.expenses.map((x: any) => [x.headCode, x.amount])).toEqual([['E1013', 1100], ['E1014', 7300]]);
    expect(r.data.totals).toEqual({ totalIncome: 5055, totalExpense: 8400, netResult: -3345, result: 'DEFICIT' });
  });

  it('a positive result is a SURPLUS and a zero result is a SURPLUS of 0', async () => {
    expect(((await svc([row('I1001', 'FEE', 0, 90), row('E1001', 'SALARY', 40, 0)]).service.getProfitLoss('2026-04-01', '2026-04-30')) as any).data.totals)
      .toEqual({ totalIncome: 90, totalExpense: 40, netResult: 50, result: 'SURPLUS' });
    expect(((await svc([]).service.getProfitLoss('2026-04-01', '2026-04-30')) as any).data.totals)
      .toEqual({ totalIncome: 0, totalExpense: 0, netResult: 0, result: 'SURPLUS' });
  });

  it('amounts are exact to the paise', async () => {
    const r: any = await svc([row('E1', 'X', 0.1, 0), row('E2', 'Y', 0.2, 0)]).service.getProfitLoss('2026-04-01', '2026-04-30');
    expect(r.data.totals.totalExpense).toBe(0.3);
  });

  it('hides heads without a posting in the period only when asked (zero transaction accounts)', async () => {
    const rows = [row('I1001', 'FEE', 0, 90), row('I1006', 'OTHER', 0, 0, false)];
    expect(((await svc(rows).service.getProfitLoss('2026-04-01', '2026-04-30', true)) as any).data.income).toHaveLength(2);
    expect(((await svc(rows).service.getProfitLoss('2026-04-01', '2026-04-30', false)) as any).data.income).toHaveLength(1);
  });

  it('reads the ledger of the period only (dates are parameters, legacy P / R codes count) and leaves the roots out', async () => {
    const { service, ds } = svc([]);
    await service.getProfitLoss('2026-04-01', '2026-11-14');
    const sql = String(ds.query.mock.calls[0][0]);
    expect(ds.query.mock.calls[0][1]).toEqual(['2026-04-01', '2026-11-14']);
    expect(sql).toContain("IN ('DR', 'P')");
    expect(sql).toContain("IN ('CR', 'R')");
    expect(sql).toContain("trans_date::date >= $1::date AND trans_date::date <= $2::date");
    expect(sql).toContain("hm.code <> 'M1000'");
    expect(sql).toContain("COALESCE(hm.pflag, '') <> 'R'");
  });

  it('refuses a missing, malformed or reversed period with a 400', async () => {
    const { service, ds } = svc([]);
    for (const [f, t] of [['', '2026-11-14'], ['2026-04-01', 'nope'], ['2026-13-40', '2026-11-14']] as any[]) {
      await expect(service.getProfitLoss(f, t)).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(service.getProfitLoss('2026-11-14', '2026-04-01')).rejects.toBeInstanceOf(BadRequestException);
    expect(ds.query).not.toHaveBeenCalled();
  });
});
