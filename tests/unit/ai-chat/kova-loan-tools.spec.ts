import { KovaLoanTools } from '../../../src/modules/ai-chat/tools/loan-tools';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';

describe('Kova loan tools (ES-1183)', () => {
  const loans: any = {
    getMemberLoansFromMaster: jest.fn().mockResolvedValue([
      { loancaseno: '55', loantype: 'RLN', loan_amt: 100000, balance: 40000.456, instal_amt: 5000, no_of_instal: 20, rate: 12, loan_date: '2025-01-05', consolidatedIntoLoancaseno: null, ledgerShowsRepaid: false },
      { loancaseno: '40', loantype: 'ELN', loan_amt: 20000, balance: 0, instal_amt: 0, no_of_instal: 10, rate: 12, loan_date: '2024-01-05', consolidatedIntoLoancaseno: '55', ledgerShowsRepaid: false },
    ]),
  };
  const position: any = {
    getPosition: jest.fn().mockResolvedValue({
      asOf: '2026-12-19', loan: { loantype: 'RLN', loanAmount: 100000, noOfInstalments: 20, monthlyPrincipal: 5000, monthlyInterest: 400, annualRate: 12 },
      ledger: { balance: 40000 }, record: { balance: 40000.46 }, difference: { ledgerMinusRecord: -0.46 },
      schedule: { instalmentsDueSoFar: 12, aheadOrBehind: 0, projectedFinish: '2027-08-01' }, notices: [{ message: 'Old EMI check' }],
    }),
  };
  const repayment: any = {
    getDueStatus: jest.fn().mockResolvedValue({ unpaidInstallments: [{ installmentNo: 7, dueDate: '2026-11-01', principalDue: 5000, interestDue: 400.123, penalDue: 25, monthsOverdue: 1 }], totalDue: 5425.12, totalPrincipalDue: 5000, totalInterestDue: 400.12, totalPenalDue: 25 }),
  };
  const tools = new KovaLoanTools(new KovaToolRegistry({} as any), loans, position, repayment, {} as any);

  it('member_loans lists loans, rounds money and explains a merged case', async () => {
    const r: any = await tools.memberLoans().run({ memberNumber: '610031521' }, {} as any);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0].balance).toBe(40000.46);
    expect(r.rows[1].note).toBe('Merged into case 55');
    expect(loans.getMemberLoansFromMaster).toHaveBeenCalledWith('610031521');
  });

  it('loan_position shows ledger vs record and notices without writing anything', async () => {
    const r: any = await tools.loanPosition().run({ memberNumber: '610031521', caseNumber: '55' }, {} as any);
    expect(r.rows.find((x: any) => x.item === 'Balance in ledger').value).toBe(40000);
    expect(r.rows.some((x: any) => x.item === 'Notice' && x.value === 'Old EMI check')).toBe(true);
    expect(position.getPosition).toHaveBeenCalledWith('610031521', '55');
  });

  it('both tools are read-only GETs behind the loan windows', () => {
    for (const t of [tools.memberLoans(), tools.loanPosition()]) {
      expect(t.readOnly).toBe(true);
      expect(t.source.http).toBe('GET');
      expect(t.requiredActions).toContain('MEMBER_LOAN_LEDGER');
    }
  });
});

describe('Kova loan_dues and book tools (ES-1183)', () => {
  const { KovaBookTools } = require('../../../src/modules/ai-chat/tools/book-tools');
  const repayment: any = { getDueStatus: jest.fn().mockResolvedValue({ unpaidInstallments: [{ installmentNo: 7, dueDate: '2026-11-01', principalDue: 5000, interestDue: 400.123, penalDue: 25, monthsOverdue: 1 }], totalDue: 5425.12, totalPrincipalDue: 5000, totalInterestDue: 400.12, totalPenalDue: 25 }) };
  const reports: any = { getDefaulterList: jest.fn().mockResolvedValue({ metadata: { totalCount: 1, unresolvedLoans: 2 }, data: [{ memberNo: 9, memberName: 'A', loanType: 'RLN', loanCaseNo: 5, balance: 1000.456, monthsOverdue: 3, unpaidInstallments: 3, penalDue: 12 }] }) };
  const loanTools = new KovaLoanTools(new KovaToolRegistry({} as any), {} as any, {} as any, repayment, reports);
  const cash: any = { getCashBookReport: jest.fn().mockResolvedValue({ openingBalance: 1000, totalReceipts: 500, totalPayments: 200, closingBalance: 1300, entries: [{ code: 'A1', headName: 'Shares', receipt: 500, payment: 0 }] }) };
  const day: any = { getDayBookGroupedReport: jest.fn().mockResolvedValue({ totalTransactions: 2, totalReceipts: 500, totalPayments: 200, cashReceipts: 500, cashPayments: 200, closingBalance: 1300, receiptGroups: [{ headName: 'Shares', entries: [{ mbNo: '1', memberName: 'A', voucherNo: 'V1', amount: 500, username: 'u' }] }], paymentGroups: [{ headName: 'Loan', entries: [{ mbNo: '2', memberName: 'B', voucherNo: 'V2', amount: 200, username: 'u' }] }] }) };
  const books = new KovaBookTools(new KovaToolRegistry({} as any), cash, day);

  it('loan_dues lists unpaid instalments with a total and asks the repayment service about that member only', async () => {
    const r: any = await loanTools.loanDues().run({ memberNumber: '610031521', caseNumber: '55' }, {} as any);
    expect(r.rows[0]).toMatchObject({ no: 7, interest: 400.12, penal: 25 });
    expect(r.summary).toContain('5425.12');
    expect(repayment.getDueStatus).toHaveBeenCalledWith('55', undefined, { mbno: '610031521' });
  });

  it('cash_book and day_book ask for the day instead of guessing it', async () => {
    await expect(books.cashBook().run({}, {} as any)).rejects.toThrow();
    await expect(books.dayBook().run({}, {} as any)).rejects.toThrow();
  });

  it('cash_book and day_book turn the reports into tables', async () => {
    const c: any = await books.cashBook().run({ date: '2026-12-18' }, {} as any);
    expect(c.rows).toEqual([{ code: 'A1', head: 'Shares', receipt: 500, payment: 0 }]);
    const d: any = await books.dayBook().run({ date: '2026-12-18' }, {} as any);
    expect(d.rows.map((x: any) => x.side)).toEqual(['Receipt', 'Payment']);
    for (const t of [books.cashBook(), books.dayBook(), loanTools.loanDues()]) { expect(t.readOnly).toBe(true); expect(t.source.http).toBe('GET'); }
  });
});

describe('Kova defaulter_list (read report served by POST)', () => {
  it('is marked POST_READ, passes only the filters given, and says how many loans were not checked', async () => {
    const reports: any = { getDefaulterList: jest.fn().mockResolvedValue({ metadata: { totalCount: 1, unresolvedLoans: 2 }, data: [{ memberNo: 9, memberName: 'A', loanType: 'RLN', loanCaseNo: 5, balance: 1000.456, monthsOverdue: 3, unpaidInstallments: 3, penalDue: 12 }] }) };
    const t = new KovaLoanTools(new KovaToolRegistry({} as any), {} as any, {} as any, {} as any, reports).defaulterList();
    expect(t.source.http).toBe('POST_READ');
    const r: any = await t.run({ minBalance: 5000, loanType: 'rln' }, {} as any);
    expect(reports.getDefaulterList).toHaveBeenCalledWith({ minBalance: 5000, loanType: 'RLN' });
    expect(r.rows[0]).toMatchObject({ memberNo: 9, balance: 1000.46, months: 3 });
    expect(r.summary).toContain('2 loan(s) sharing a case number');
    expect(() => new KovaToolRegistry({} as any).register(t)).not.toThrow();
  });
});
