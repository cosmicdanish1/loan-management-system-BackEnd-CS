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

  it('registers 12 read-only tools with unique names', () => {
    const all = t.all();
    expect(all).toHaveLength(12);
    expect(new Set(all.map((x) => x.name)).size).toBe(12);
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
