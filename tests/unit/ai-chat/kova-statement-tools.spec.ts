import { KovaStatementTools, firstList, tableFrom } from '../../../src/modules/ai-chat/tools/statement-tools';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';
import { AdminModule } from '../../../src/modules/admin/admin.module';
import { ReportV2Module } from '../../../src/modules/report/report-v2.module';
import { LoanV2Module } from '../../../src/modules/loan/loan-v2.module';
import { TransactionV2Module } from '../../../src/modules/transaction/transaction-v2.module';

const ctx: any = { username: 'u', allowed: null };
const exported = (m: any): string[] => (Reflect.getMetadata('exports', m) || []).map((x: any) => x?.name);

describe('Kova statement, report, demand, help and admin tools', () => {
  const members: any = { getMemberProfile: jest.fn().mockResolvedValue({ fullName: 'A B', officeName: 'HO', dateOfBirth: new Date(1980, 0, 5), basicPay: 1000.456, nominee: { name: 'C', relation: 'Wife' }, balances: { shares: 500 } }) };
  const deposits: any = { getSavingStatement: jest.fn().mockResolvedValue({ transactions: [{ date: new Date(2026, 11, 1), amount: 10.126, particulars: 'x', nested: { a: 1 } }] }), getRDStatement: jest.fn().mockResolvedValue([{ a: 1 }]) };
  const ledger: any = { getDetailLedger: jest.fn().mockResolvedValue({ data: [{ date: '2026-12-01', debit: 5 }] }) };
  const statements: any = {
    getBalanceSheet: jest.fn().mockResolvedValue({ data: [{ head: 'Cash', closing: 5 }] }),
    getProfitLoss: jest.fn().mockResolvedValue({ data: { income: [{ headCode: 'I1', headName: 'Interest', amount: 100 }], expenses: [{ headCode: 'E1', headName: 'Rent', amount: 40 }], totals: { totalIncome: 100, totalExpense: 40, netResult: 60, result: 'SURPLUS' } } }),
  };
  const loans: any = { getNewLoanDisbursed: jest.fn().mockResolvedValue({ rows: [{ memberNo: 1 }] }), getSuretyRegister: jest.fn().mockResolvedValue({ rows: [] }) };
  const loanQuery: any = { getEmiScheduleFromMaster: jest.fn().mockResolvedValue([{ emi: 1 }]) };
  const demand: any = { getDemandList: jest.fn().mockResolvedValue([
    { memberNo: 1, memberName: 'A', totalDemand: 100, balance: 0, status: 'Paid' },
    { memberNo: 2, memberName: 'B', totalDemand: 50.5, balance: 50.5, status: 'Unpaid' },
  ]) };
  const knowledge: any = { search: jest.fn().mockReturnValue([{ source: 'g.md', heading: 'Penalty', text: 'Penalty is 1%' }]) };
  const chat: any = { health: jest.fn().mockResolvedValue({ providers: { localModel: 'qwen2.5:3b', localOnly: true }, last24h: { total: 4, ok: 3 } }) };
  const t = new KovaStatementTools(new KovaToolRegistry({} as any), members, deposits, ledger, statements, loans, loanQuery, demand, knowledge, chat);
  const by = (n: string) => t.all().find((x) => x.name === n)!;

  it('registers 13 read-only tools with unique names', () => {
    const all = t.all();
    expect(all).toHaveLength(13);
    expect(new Set(all.map((x) => x.name)).size).toBe(13);
    expect(all.every((x) => x.readOnly)).toBe(true);
    expect(all.filter((x) => x.source.http === 'POST_READ').map((x) => x.name).sort()).toEqual(['demand_list', 'general_ledger', 'new_loans', 'rd_statement', 'saving_statement']);
  });
  it('member_profile shows dates and rounds money', async () => {
    const r: any = await by('member_profile').run({ memberNumber: '610031521' }, ctx);
    expect(r.rows.find((x: any) => x.item === 'Date of birth').value).toBe('1980-01-05');
    expect(r.rows.find((x: any) => x.item === 'Basic pay').value).toBe(1000.46);
  });
  it('statements pass the member and period and flatten the rows', async () => {
    const r: any = await by('saving_statement').run({ memberNumber: '610031521', fromDate: '2026-12-01' }, ctx);
    expect(deposits.getSavingStatement).toHaveBeenCalledWith({ memberNo: '610031521', fromDate: '2026-12-01', toDate: undefined });
    expect(r.rows[0]).toEqual({ date: '2026-12-01', amount: 10.13, particulars: 'x' });
    expect(r.columns.map((c: any) => c.key)).not.toContain('nested');
  });
  it('general_ledger and P&L and new loans ask for the period when it is missing', async () => {
    await expect(by('general_ledger').run({ headCode: 'l1004' }, ctx)).rejects.toThrow(/period/);
    await expect(by('profit_loss').run({}, ctx)).rejects.toThrow(/period/);
    await expect(by('new_loans').run({ fromDate: '2026-12-01' }, ctx)).rejects.toThrow(/period/);
    await by('general_ledger').run({ headCode: 'l1004', fromDate: '2026-12-01', toDate: '2026-12-31' }, ctx);
    expect(ledger.getDetailLedger).toHaveBeenCalledWith(expect.objectContaining({ head_code: 'L1004' }));
  });
  it('profit_loss summarises surplus', async () => {
    const r: any = await by('profit_loss').run({ fromDate: '2026-04-01', toDate: '2026-12-31' }, ctx);
    expect(r.summary).toBe('Income 100, expense 40, surplus 60');
    expect(r.rows.map((x: any) => x.side)).toEqual(['Income', 'Expense']);
  });
  it('balance_sheet shows both sides as rows and the totals as a readable line, never as raw JSON', async () => {
    statements.getBalanceSheet.mockResolvedValueOnce({ data: { liabilities: [{ headCode: 'L1001', headName: 'SHARE CAPITAL', openingBalance: 10, debit: 0, credit: 5, closingBalance: 15 }], assets: [{ headCode: 'A1001', headName: 'CASH', openingBalance: 3, debit: 2, credit: 0, closingBalance: 5 }], totals: { totalLiabilities: 15, totalAssets: 5, netResult: 0, difference: -10 } } });
    const r: any = await by('balance_sheet').run({}, ctx);
    expect(r.rows.map((x: any) => [x.side, x.code, x.closing])).toEqual([['Liabilities', 'L1001', 15], ['Assets', 'A1001', 5]]);
    expect(r.summary).toBe('Total liabilities 15, total assets 5. The two sides differ by 10 (assets lower)');
    expect(r.summary).not.toContain('{');
    expect(r.columns.map((c: any) => c.key)).toEqual(['side', 'code', 'head', 'opening', 'debit', 'credit', 'closing']);
  });
  it('balance_sheet says when the two sides agree', async () => {
    statements.getBalanceSheet.mockResolvedValueOnce({ data: { liabilities: [], assets: [], totals: { totalLiabilities: 7, totalAssets: 7, netResult: 0, difference: 0 } } });
    const r: any = await by('balance_sheet').run({ asOnDate: '2026-12-31' }, ctx);
    expect(r.summary).toBe('Total liabilities 7, total assets 7. The two sides agree');
    expect(r.title).toBe('Balance sheet as on 2026-12-31');
  });
  it('profit_loss_compare puts two periods side by side with the change, and asks for a missing period', async () => {
    statements.getProfitLoss.mockResolvedValueOnce({ data: { income: [{ headCode: 'I1', headName: 'Interest', amount: 100 }], expenses: [{ headCode: 'E1', headName: 'Rent', amount: 40 }], totals: { netResult: 60 } } });
    statements.getProfitLoss.mockResolvedValueOnce({ data: { income: [{ headCode: 'I1', headName: 'Interest', amount: 150 }], expenses: [{ headCode: 'E2', headName: 'Salary', amount: 20 }], totals: { netResult: 130 } } });
    const r: any = await by('profit_loss_compare').run({ fromDate: '2026-04-01', toDate: '2026-06-30', compareFromDate: '2026-07-01', compareToDate: '2026-09-30' }, ctx);
    expect(r.compare).toBe(true);
    expect(r.rows.find((x: any) => x.code === 'I1')).toMatchObject({ a: 100, b: 150, change: 50 });
    expect(r.rows.find((x: any) => x.code === 'E1')).toMatchObject({ a: 40, b: 0, change: -40 });
    expect(r.rows.find((x: any) => x.code === 'E2')).toMatchObject({ a: 0, b: 20, change: 20 });
    expect(r.summary).toContain('better by 70');
    expect(r.cards).toHaveLength(3);
    await expect(by('profit_loss_compare').run({ fromDate: '2026-04-01', toDate: '2026-06-30' }, ctx)).rejects.toThrow(/second period/);
  });
  it('profit_loss_compare puts the earlier period first even when the question named the later one first', async () => {
    statements.getProfitLoss.mockResolvedValueOnce({ data: { income: [{ headCode: 'I1', headName: 'Interest', amount: 150 }], expenses: [], totals: { netResult: 150 } } });
    statements.getProfitLoss.mockResolvedValueOnce({ data: { income: [{ headCode: 'I1', headName: 'Interest', amount: 100 }], expenses: [], totals: { netResult: 100 } } });
    const r: any = await by('profit_loss_compare').run({ fromDate: '2026-07-01', toDate: '2026-09-30', compareFromDate: '2026-04-01', compareToDate: '2026-06-30' }, ctx);
    expect(r.title).toBe('Profit and loss compared: 2026-04-01 to 2026-06-30 with 2026-07-01 to 2026-09-30');
    expect(r.rows[0]).toMatchObject({ a: 100, b: 150, change: 50 });
    expect(r.summary).toContain('Earlier period result 100, later period 150: better by 50');
  });
  it('a table never shows a row-index column called key', () => {
    const r = tableFrom([{ key: 0, memberNo: '1' }, { key: 1, memberNo: '2' }], 'x');
    expect(r.columns.map((c) => c.key)).toEqual(['memberNo']);
  });
  it('profit_loss, balance_sheet and demand_list carry cards and a chart', async () => {
    const pl: any = await by('profit_loss').run({ fromDate: '2026-04-01', toDate: '2026-12-31' }, ctx);
    expect(pl.cards.map((c: any) => c.label)).toEqual(['Income', 'Expense', 'Surplus']);
    expect(pl.chart.points.map((p: any) => p.group)).toEqual(['Income', 'Expense']);
    statements.getBalanceSheet.mockResolvedValueOnce({ data: { liabilities: [], assets: [], totals: { totalLiabilities: 7, totalAssets: 9, difference: 2 } } });
    const bs: any = await by('balance_sheet').run({}, ctx);
    expect(bs.cards[2]).toMatchObject({ label: 'Difference', tone: 'bad' });
    const dl: any = await by('demand_list').run({ month: 'DEC', year: '2026' }, ctx);
    expect(dl.cards.map((c: any) => c.label)).toEqual(['Members', 'Total demand', 'Paid', 'Unpaid']);
    expect(dl.chart.points).toEqual([{ label: 'Paid', value: 1 }, { label: 'Unpaid', value: 1 }]);
  });
  it('balance_sheet needs the P&L / balance sheet window right', () => {
    expect(by('balance_sheet').requiredActions).toEqual(['P_L_BALANCE_SHEET']);
    expect(by('surety_register').requiredActions).toEqual(['SURETY_REGISTER']);
  });
  it('demand_list asks for month and year, filters unpaid and totals', async () => {
    await expect(by('demand_list').run({}, ctx)).rejects.toThrow(/month/);
    await expect(by('demand_list').run({ month: 'DEC' }, ctx)).rejects.toThrow(/year/);
    const r: any = await by('demand_list').run({ month: 'dec', year: '2026', status: 'Unpaid' }, ctx);
    expect(demand.getDemandList).toHaveBeenCalledWith({ month: 'DEC', year: '2026' });
    expect(r.rows).toHaveLength(1);
    expect(r.summary).toBe('1 member(s), total demand 50.5');
  });
  it('explain_rule quotes the guides and asks again when nothing matches', async () => {
    const r: any = await by('explain_rule').run({ topic: 'penalty' }, ctx);
    expect(r.rows[0].text).toBe('Penalty is 1%');
    knowledge.search.mockReturnValueOnce([]);
    await expect(by('explain_rule').run({ topic: 'zzz' }, ctx)).rejects.toThrow(/could not find/);
  });
  it('ai_usage_report is administrator-only', async () => {
    expect(by('ai_usage_report').adminOnly).toBe(true);
    const r: any = await by('ai_usage_report').run({}, ctx);
    expect(r.summary).toBe('4 question(s), 3 answered');
  });
  it('firstList and tableFrom handle odd shapes', () => {
    expect(firstList(null)).toEqual([]);
    expect(firstList({ data: { entries: [1] } })).toEqual([1]);
    expect(tableFrom([], 'x').rows).toEqual([]);
  });
  it('every service the tools inject is exported by its module', () => {
    expect(exported(ReportV2Module)).toEqual(expect.arrayContaining(['MemberReportsService', 'DepositReportsService', 'CashBookReportsService', 'FinancialStatementsService', 'LoanReportsService']));
    expect(exported(LoanV2Module)).toContain('LoanQueryService');
    expect(exported(TransactionV2Module)).toContain('DemandReportService');
    expect(AdminModule).toBeDefined();
  });
});
