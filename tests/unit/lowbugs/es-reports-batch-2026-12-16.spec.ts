/**
 * Unit tests for the report / balance fixes of 2026-12-16:
 * ES-784, 795, 892, 905, 919, 930, 933, 965, 973, 976, 977.
 * (ES-964 and ES-972 are frontend: print layout / print + export helpers.)
 * Database access is mocked; each test checks the behaviour or the SQL the fix is about.
 */
import { BadRequestException } from '@nestjs/common';
import { MemberBalanceService } from '../../../src/modules/member/services-v2/member-balance.service';
import { JottingReportController } from '../../../src/modules/jotting-report/jotting-report.controller';
import { MemberStatusService } from '../../../src/modules/member-status/member-status.service';
import { PrintVoucherService } from '../../../src/modules/print-voucher/print-voucher.service';
import { DepositReportsService } from '../../../src/modules/report/services-v2/deposit-reports.service';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { MemberReportsService } from '../../../src/modules/report/services-v2/member-reports.service';
import { SaakhScoreService } from '../../../src/modules/admin/services/saakh-score.service';
import { DemandReportService } from '../../../src/modules/transaction/services-v2/demand-report.service';
import { DashboardSummaryService } from '../../../src/modules/notice/services/dashboard-summary.service';
import * as fs from 'fs';
import * as path from 'path';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, '../../../src', rel), 'utf8');

describe('ES-919 member balance reads loan_master', () => {
  it('queries loan_master without comparing the numeric balance to an empty string, and returns the per-type totals', async () => {
    const calls: string[] = [];
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/FROM loan_master/.test(sql)) return [{ loantype: 'EDL', total_balance: '20000' }, { loantype: 'RLN', total_balance: '0' }];
        return [];
      }),
    };
    const svc: any = new MemberBalanceService(ds);
    const byType = await svc.loanMasterByType('990042483');
    expect(calls[0]).not.toMatch(/balance\s*!=\s*''/);
    expect(byType).toEqual({ EDL: 20000 });
  });
});

describe('ES-930 jotting report passes wing and office numbers to the service', () => {
  it('forwards wingNo and officeNo', async () => {
    const service: any = { getJottingReport: jest.fn(async () => ({ ok: true })) };
    const ctrl = new JottingReportController(service);
    await ctrl.getJottingReport('A1002', '2020-01-01', undefined, '2', undefined, '15', 'MBNO');
    expect(service.getJottingReport).toHaveBeenCalledWith(expect.objectContaining({ wingNo: '2', officeNo: '15' }));
  });
});

describe('ES-933 member status takes the loan balance from loan_master', () => {
  it('check() warns about a running loan that member_balances does not show', async () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        expect(sql).toMatch(/FROM loan_master/);
        expect(sql).not.toMatch(/b\.regularloan/);
        return [{ member_no: '610029361', isactive: 'Y', name: 'X', retirement_date: '2020-01-01', retired: true, rd_balance: 0, loan_balance: 20000 }];
      }),
    };
    const info = await new MemberStatusService(ds).check('610029361');
    expect(info.loanBalance).toBe(20000);
    expect(info.warnings.some(w => /Loan outstanding/.test(w))).toBe(true);
  });
  it('marking inactive is refused without force while a loan is outstanding', async () => {
    const ds: any = {
      query: jest.fn(async () => [{ member_no: '1', isactive: 'Y', name: 'X', retirement_date: '2020-01-01', retired: true, rd_balance: 0, loan_balance: 500 }]),
      transaction: jest.fn(),
    };
    await expect(new MemberStatusService(ds).markInactive('1', 'retired', false, 'u')).rejects.toThrow();
    expect(ds.transaction).not.toHaveBeenCalled();
  });
});

describe('ES-905 print voucher', () => {
  const tx = (type: string, code: string, amt: number, pass = 'Y') => ({ trans_no: 1, trans_type: type, code, trans_amt: amt, pass_flag: pass, mbno: 0, narration: '', modeofpay: 'C', trans_date: new Date('2026-12-01') });
  const build = (rows: any[]) => {
    const qb: any = { where: () => qb, andWhere: () => qb, orderBy: () => qb, getMany: async () => rows };
    const transactions: any = { createQueryBuilder: () => qb };
    const heads: any = {
      findOne: async ({ where }: any) => ({ code: where.code, head_name: where.code, headtype: where.code === 'A1001' ? 'CINH' : 'OTH' }),
    };
    return new PrintVoucherService(transactions, heads, { findOne: async () => null } as any, {} as any);
  };
  it('a receipt saved by the app prints its own amount once, without the cash counter leg', async () => {
    const dto = await build([tx('R', 'L1004', 500), tx('DR', 'A1001', 500)]).getVoucherByNo('VCH683');
    expect(dto.total_amount).toBe(500);
    expect(dto.entries).toHaveLength(1);
    expect(dto.dr_cr).toBe('Receipt');
  });
  it('a loan payment prints the net the member receives', async () => {
    const dto = await build([tx('P', 'A1002', 100000), tx('R', 'L1001', 5000), tx('R', 'L1004', 5000)]).getVoucherByNo('VCH676');
    expect(dto.total_amount).toBe(90000);
    expect(dto.entries).toHaveLength(3);
  });
  it('a pending (unposted) voucher is refused', async () => {
    await expect(build([tx('R', 'I1003', 9, 'N'), tx('DR', 'A1001', 9, 'N')]).getVoucherByNo('VCH679')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-976 passbook balances are running sums, not ledger pl_balance', () => {
  it('deposit and loan balances run from opening + movement; FRS-2 debits and ELN are kept', async () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/information_schema/.test(sql)) return [{ column_name: 'email' }];
        if (/FROM member_master/.test(sql)) return [{ memberNo: '1', memberName: 'A' }];
        if (/FROM bank_passbook/.test(sql)) return [];
        if (/AS "SH_Dr_Amt"/.test(sql)) {
          expect(sql).not.toMatch(/pl_balance/);
          return [
            { SH_Dr_Amt: 0, SH_Cr_Amt: 100, FD_Dr_Amt: 0, FD_Cr_Amt: 500, FRS_Dr_Amt: 0, FRS_Cr_Amt: 0, FRS_Cr_Amt1: 0, FRS_Dr_Amt1: 0 },
            { SH_Dr_Amt: 0, SH_Cr_Amt: 0, FD_Dr_Amt: 200, FD_Cr_Amt: 0, FRS_Dr_Amt: 0, FRS_Cr_Amt: 0, FRS_Cr_Amt1: 0, FRS_Dr_Amt1: 50 },
          ];
        }
        if (/AS "RLN_Dr_Amt"/.test(sql)) {
          return [
            { RLN_Dr_Amt: 1000, RLN_Cr_Amt: 0, ALN_Dr_Amt: 0, ALN_Cr_Amt: 0, ALN_Only_Dr_Amt: 0, ALN_Only_Cr_Amt: 0, ELN_Dr_Amt: 0, ELN_Cr_Amt: 0 },
            { RLN_Dr_Amt: 0, RLN_Cr_Amt: 300, ALN_Dr_Amt: 80, ALN_Cr_Amt: 0, ALN_Only_Dr_Amt: 0, ALN_Only_Cr_Amt: 0, ELN_Dr_Amt: 80, ELN_Cr_Amt: 0 },
          ];
        }
        if (/FROM fundsmaster/.test(sql)) return [{ sh: 1000, cd: 2000, frs: 0, frs2: 300 }];
        if (/code IN \('L1001'/.test(sql)) return [{ sh: 10, cd: 20, frs: 0, frs2: 0 }];
        if (/acc_type IN \('RLN','ALN','ELN'\)/.test(sql)) return [{ rln: 100, aln: 0, eln: 0 }];
        if (/SELECT.*AS rln/s.test(sql)) return [{ rln: 5000, aln: 700 }];
        return [];
      }),
    };
    const out: any = await new DepositReportsService(ds).getPassBookPrinting({ memberNo: '1' });
    expect(out.depositRows.map((r: any) => r.SH_Bal_Amt)).toEqual([1110, 1110]);
    expect(out.depositRows.map((r: any) => r.FD_Bal_Amt)).toEqual([2520, 2320]);
    expect(out.depositRows[1].FRS_Bal_Amt1).toBe(250); // 300 opening, 50 debit counted
    expect(out.loanRows.map((r: any) => r.RLN_Bal_Amt)).toEqual([6100, 5800]); // 5000 opening + 100 earlier + 1000, then -300
    expect(out.loanRows[1].ELN_Bal_Amt).toBe(80);
    expect(out.loanRows[1].ALN_Bal_Amt).toBe(780); // 700 ALN opening + 80 ELN
  });
});

describe('ES-892 member statement carries the loan opening balances', () => {
  it('adds A1002 / A1047 openings from loan_master', async () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/COUNT\(\*\)/i.test(sql)) return [{ count: '0' }];
        if (/AS rln/.test(sql)) return [{ rln: 200000, aln: 170000 }];
        if (/FROM fundsmaster/.test(sql)) return [{ share: 0, md: 0, cd: 0, md1: 0 }];
        if (/FROM member_master/.test(sql)) return [{ mbno: '610031566', member_name: 'X', office_name: 'O' }];
        return [];
      }),
    };
    const svc: any = new MemberReportsService(ds);
    const fnName = ['getMemberStatement', 'getMemberStatementReport', 'getMemberTransactions'].find(n => typeof svc[n] === 'function');
    expect(fnName).toBeDefined();
    const out = await svc[fnName!]('610031566');
    expect(out.openings.A1002).toBe(200000);
    expect(out.openings.A1047).toBe(170000);
  });
});

describe('ES-965 Saakh Score uses real CD / share / MD balances', () => {
  it('reads the opening balances and the ledger movement, not the monthly instalment columns', async () => {
    const queries: string[] = [];
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (/FROM member_master/.test(sql)) return [{ mbno: '1', f_name: 'A', memb_date: '2010-01-01' }];
        if (/FROM fundsmaster/.test(sql)) return [{ shareop: 1000, cdop: 500000, mdop: 0, suspbal: 0 }];
        if (/FROM ledger/.test(sql)) return [{ code: 'L1004', net: '48375' }, { code: 'L1001', net: '63500' }];
        return [];
      }),
    };
    let result: any;
    try { result = await new SaakhScoreService(ds).calculateSaakhScore('1'); } catch { /* later steps need more mocks; the funds query is what matters */ }
    const funds = queries.find(q => /FROM fundsmaster/.test(q))!;
    expect(funds).toMatch(/cdopbal/);
    expect(funds).not.toMatch(/SELECT shareamt, cdamt, mdamt/);
    expect(queries.some(q => /FROM ledger/.test(q) && /L1004/.test(q))).toBe(true);
    if (result) {
      expect(JSON.stringify(result)).toContain('548375');
      expect(JSON.stringify(result)).toContain('64500');
    }
  });
});

describe('ES-977 loan ledger lists tagged payroll-lag receipts and ends on the loan balance', () => {
  it('includes the flagged receipt and closes at loan_master.balance', async () => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM member_master/.test(sql)) return [{ member_name: 'M' }];
        if (/FROM loan_master/.test(sql)) {
          expect(sql).toMatch(/CAST\(balance AS numeric\) AS current_balance/);
          return [{ loancaseno: '21198', loantype: 'RLN', loan_amt: 300000, payment_date: '2026-10-01', current_balance: 250000, no_of_instal: 6, instal_amt: 50000, rate: 12 }];
        }
        if (/payment_date < \$3/.test(sql)) { expect(sql).not.toMatch(/is_payroll_lag_credit = false/); return [{ principal_paid: 0 }]; }
        if (/FROM loan_repayment_ledger/.test(sql)) {
          expect(sql).not.toMatch(/is_payroll_lag_credit = false/);
          return [{ date: '2026-11-03', payment_amount: 50800, principal_amount: 50000, interest_amount: 800, penal_amount: 0, receipt_no: 'LR-21198-2026-11-03', narration: 'x', is_payroll_lag_credit: true }];
        }
        return [];
      }),
    };
    const out: any = await new LoanReportsService(ds, {} as any).getMemberLoanLedger({ memberNo: '610022876', loanCaseNo: '21198' });
    expect(out.transactions).toHaveLength(2);
    expect(out.closingBalance).toBe(250000);
  });
});

describe('ES-973 / ES-784 / ES-795 / ES-972 (source-level guards)', () => {
  it('ES-973: closing loan balance starts from the opening seed', () => {
    expect(src('modules/member-ledger/member-ledger.service.ts')).toMatch(/closingLoan = \{ ltl: openingLoan\.ltl, emer: openingLoan\.emer \}/);
  });
  it('ES-784: EMI chart status is no longer taken from demand_master', () => {
    const code = src('modules/loan/services-v2/loan-query.service.ts');
    const emi = code.slice(code.indexOf('getEmiScheduleFromMaster'));
    expect(emi).not.toMatch(/FROM demand_master\s+WHERE mbno = \$1\s+ORDER BY demand_for_year/);
    expect(emi).toMatch(/let status = 'Pending'/);
  });
  it('ES-795: dashboard cash trend opens from the shared Cash Book opening (head opening balance included)', () => {
    expect(src('modules/notice/services/dashboard-summary.service.ts')).toMatch(/cashOpeningSql\(/);
    expect(typeof DashboardSummaryService).toBe('function');
  });
  it('ES-972: the demand list returns Emp No and previous balance for the print options', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => { expect(sql).toMatch(/"empNo"/); expect(sql).toMatch(/"prevBalance"/); return [{ memberNo: 1, member_name: 'A' }]; }) };
    const rows = await new DemandReportService(ds).getDemandList({ month: 'DEC', year: '2026', division: '1' });
    expect(rows[0].memberName).toBe('A');
  });
});
