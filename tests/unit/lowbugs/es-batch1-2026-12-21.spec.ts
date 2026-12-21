import { BadRequestException } from '@nestjs/common';
import { PrintVoucherService } from '../../../src/modules/print-voucher/print-voucher.service';
import { MemberBalanceService } from '../../../src/modules/member/services-v2/member-balance.service';
import { LoanQueryService } from '../../../src/modules/loan/services-v2/loan-query.service';
import { LoanEligibilityService } from '../../../src/modules/loan/services-v2/loan-eligibility.service';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';
import { JottingReportController } from '../../../src/modules/jotting-report/jotting-report.controller';
import { UtilitiesController } from '../../../src/modules/utilities/utilities.controller';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { ROLES_KEY } from '../../../src/modules/auth/decorators/roles.decorator';
import { UserRole } from '../../../src/modules/auth/entities/user.entity';
import * as fs from 'fs';
import * as path from 'path';

// ES-905 / ES-919 / ES-880 / ES-977 / ES-957 / ES-896 / ES-873 / ES-458 (batch 1, 2026-12-21)

describe('ES-905 print voucher: a pending (unposted) voucher does not print', () => {
  const build = (rows: any[]) => {
    const qb: any = { where: () => qb, andWhere: () => qb, orderBy: () => qb, getMany: async () => rows };
    const trans: any = { createQueryBuilder: () => qb };
    return new PrintVoucherService(trans, { findOne: async () => ({ headtype: 'X', head_name: 'H' }) } as any, { findOne: async () => null } as any, {} as any);
  };
  const row = (pass_flag: string | null) => ({ trans_no: 1, trans_date: new Date(), trans_type: 'R', mbno: 0, code: 'L1004', trans_amt: 500, narration: '', pass_flag });

  it('the Transactions entity now maps pass_flag (the guard always saw undefined before)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/modules/print-voucher/entities/transactions.entity.ts'), 'utf8');
    expect(src).toMatch(/name: 'pass_flag'/);
  });
  it('refuses to print a voucher whose rows are all pass_flag N', async () => {
    await expect(build([row('N')]).getVoucherByNo('VCH679')).rejects.toThrow(/not posted yet/);
  });
  it('prints a posted voucher', async () => {
    const dto = await build([row('Y')]).getVoucherByNo('VCH683');
    expect(dto.total_amount).toBe(500);
  });
  it('prints a voucher with no pass_flag (older rows)', async () => {
    const dto = await build([row(null)]).getVoucherByNo('VCH1');
    expect(dto.entries).toHaveLength(1);
  });
});

describe('ES-919 member balance quick / grouped loan types', () => {
  it('quick balance counts loan_master loans for a member with no member_balances row', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/FROM member_balances/.test(sql)) return [];
      if (/FROM loan_master/.test(sql)) return [{ loantype: 'RLN', total_balance: '20000' }];
      return [];
    });
    const svc = new MemberBalanceService({ query: q } as any);
    const r = await svc.getQuickBalance('990042483');
    expect(r.totalLoans).toBe(20000);
    expect(r.netBalance).toBe(-20000);
  });
  it('loan types are grouped upper-case and trimmed in SQL (rln and RLN are one head)', async () => {
    const q = jest.fn(async () => []);
    await new MemberBalanceService({ query: q } as any).getQuickBalance('1');
    const sql = q.mock.calls.map((c: any) => c[0]).join('\n');
    expect(sql).toContain("UPPER(TRIM(loantype))");
  });
});

describe('ES-880 loan_master loans count for balances and exposure', () => {
  it('balances summary uses the higher of member_balances and loan_master', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/FROM member_balances/.test(sql)) return [{ share_balance: 0, regular_loan_bal: 0, emergency_loan_bal: 0 }];
      return [{ rln: 900180000, aln: 20000 }];
    });
    const r = await new LoanQueryService({ query: q } as any, {} as any).getMemberBalancesSummary('990042483');
    expect(r.regularLoanBal).toBe(900180000);
    expect(r.emergencyLoanBal).toBe(20000);
  });
  it('does not double count when member_balances already holds the loan', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/FROM member_balances/.test(sql)) return [{ share_balance: 1, regular_loan_bal: 50000, emergency_loan_bal: 0 }];
      return [{ rln: 50000, aln: 0 }];
    });
    const r = await new LoanQueryService({ query: q } as any, {} as any).getMemberBalancesSummary('1');
    expect(r.regularLoanBal).toBe(50000);
  });
  it('exposure check reads the higher figure', async () => {
    const q = jest.fn(async (sql: string) => (/member_balances/.test(sql) ? [{ total: 0 }] : [{ total: 20000 }]));
    const svc: any = new LoanEligibilityService({ query: q } as any, {} as any, {} as any);
    expect(await svc.getExistingOutstanding('990042483', 'RLN')).toBe(20000);
  });
});

describe('ES-977 repayment summary balance equals loan_master.balance', () => {
  it('current_balance is lm.balance, no schedule-version branch', async () => {
    const q = jest.fn(async () => [{ loancaseno: '21198', loantype: 'RLN', mbno: 1, current_balance: 250000, balance: 250000 }]);
    const svc: any = Object.create(LoanRepaymentService.prototype);
    svc.dataSource = { query: q };
    await svc.getLoanRepaymentSummary('21198', '610022876');
    const sql: string = q.mock.calls[0][0];
    expect(sql).toMatch(/lm\.balance as current_balance/);
    expect(sql).not.toMatch(/loan_schedule_versions/);
  });
});

describe('ES-957 / ES-873 route rights', () => {
  it('Jotting Report needs a window right', () => {
    const meta = Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, JottingReportController);
    expect(Array.isArray(meta) && meta.length > 0).toBe(true);
  });
  it('Loan Entry is administrator-only', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, UtilitiesController.prototype.saveLoanEntry);
    expect(roles).toEqual([UserRole.ADMIN]);
  });
});

describe('ES-896 nil certificate returns interest and penal dues', () => {
  it('each outstanding loan carries interestDue and penalDue from the due engine; isNil stays false', async () => {
    const q = jest.fn(async (sql: string) => {
      if (/FROM member_master/.test(sql)) return [{ member_name: 'Mr A ANAND', doj: null }];
      return [{ loan_type: 'RLN', case_no: 889295, balance: '200000' }];
    });
    const repayment: any = { getDueStatus: jest.fn(async () => ({ unpaidInstallments: [{ interestDue: 100.5, penalDue: 20 }, { interestDue: 50, penalDue: 5 }] })) };
    const r: any = await new LoanReportsService({ query: q } as any, repayment).getLoanNilCertificate('610031566');
    expect(r.isNil).toBe(false);
    expect(r.outstandingLoans[0]).toMatchObject({ balance: 200000, interestDue: 150.5, penalDue: 25 });
  });
  it('a loan whose dues cannot be worked out is still outstanding with zero dues', async () => {
    const q = jest.fn(async (sql: string) => (/FROM member_master/.test(sql) ? [{ member_name: 'X', doj: null }] : [{ loan_type: 'ALN', case_no: 1, balance: '3000' }]));
    const repayment: any = { getDueStatus: jest.fn(async () => { throw new Error('no schedule'); }) };
    const r: any = await new LoanReportsService({ query: q } as any, repayment).getLoanNilCertificate('1');
    expect(r.isNil).toBe(false);
    expect(r.outstandingLoans[0]).toMatchObject({ interestDue: 0, penalDue: 0 });
  });
  it('a member with no loans is nil', async () => {
    const q = jest.fn(async (sql: string) => (/FROM member_master/.test(sql) ? [{ member_name: 'X', doj: null }] : []));
    const r: any = await new LoanReportsService({ query: q } as any, {} as any).getLoanNilCertificate('1');
    expect(r.isNil).toBe(true);
  });
  it('a text member number is a 400', async () => {
    await expect(new LoanReportsService({ query: jest.fn() } as any, {} as any).getLoanNilCertificate('abc')).rejects.toThrow(BadRequestException);
  });
});

describe('ES-458 Pass: no system-clock fallback for the EMI application date', () => {
  it('falls back to the voucher (working) date, not new Date()', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../../src/modules/transaction/services-v2/pass-transaction.service.ts'), 'utf8');
    expect(src).toMatch(/const appDate = loan\.app_date \? new Date\(loan\.app_date\) : loanPostDate;/);
  });
});
