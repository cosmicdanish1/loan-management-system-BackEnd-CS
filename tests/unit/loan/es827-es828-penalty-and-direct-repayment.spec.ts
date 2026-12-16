// ES-827: a part payment of a penalty leaves the rest of it due. ES-828: POST /loans/repayment no longer posts directly.
import { BadRequestException } from '@nestjs/common';
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';

const build = (penalRows: any[]) => {
  const qr: any = {
    query: jest.fn(async (sql: string) => {
      if (/FROM loan_rb_schedule/.test(sql)) return [];
      if (/SUM\(principal_amount\), 0\) as principal_paid/.test(sql)) return [{ principal_paid: 0, interest_paid: 0 }];
      if (/penal_amount > 0/.test(sql)) return penalRows;
      return [];
    }),
  };
  const svc: any = new LoanRepaymentService({ query: jest.fn() } as any, {} as any, {} as any);
  svc.getCurrentScheduleVersion = jest.fn(async () => null);
  svc.getLoanPenaltyPolicy = jest.fn(async () => ({ enabled: true, annualRate: 15 }));
  svc.getEffectiveGraceDay = jest.fn(async () => 10);
  svc.getPayrollLagPrincipalOffset = jest.fn(async () => 0);
  const loan = { mbno: '5', loantype: 'RLN', loan_amt: 50000, no_of_instal: 12, instal_amt: 4479.67, payment_date: '2026-09-05', delay_months: 0, smpenalpct: 0, smpenaldiv: 0 };
  return { qr, run: () => svc.getInstallmentStatus(qr, '77', loan, new Date('2026-12-10'), false, false) as Promise<any[]> };
};

describe('ES-827 a part-paid penalty keeps its remainder due', () => {
  it('with no penalty paid yet, the first overdue instalment owes the full penalty', async () => {
    const rows = await build([]).run();
    const first = rows[0];
    expect(first.penalDue).toBeGreaterThan(0);
  });
  it('after 50 of it was paid, the instalment owes the penalty minus 50 (it used to owe nothing)', async () => {
    const full = (await build([]).run())[0];
    const m = full.dueDate.getMonth() + 1, y = full.dueDate.getFullYear();
    const after = (await build([{ payment_month: m, payment_year: y, penal_paid: 50 }]).run())[0];
    expect(after.penalDue).toBeCloseTo(Math.round((full.penalDue - 50) * 100) / 100, 2);
    expect(after.penalDue).toBeGreaterThan(0);
  });
  it('once the whole penalty is paid nothing is owed, and never a negative amount', async () => {
    const full = (await build([]).run())[0];
    const m = full.dueDate.getMonth() + 1, y = full.dueDate.getFullYear();
    const paid = (await build([{ payment_month: m, payment_year: y, penal_paid: full.penalDue }]).run())[0];
    expect(paid.penalDue).toBe(0);
    const over = (await build([{ payment_month: m, payment_year: y, penal_paid: full.penalDue + 500 }]).run())[0];
    expect(over.penalDue).toBe(0);
  });
  it('a penalty paid for one month does not touch the next instalment', async () => {
    const base = await build([]).run();
    const m = base[0].dueDate.getMonth() + 1, y = base[0].dueDate.getFullYear();
    const after = await build([{ payment_month: m, payment_year: y, penal_paid: 10 }]).run();
    expect(after[1].penalDue).toBe(base[1].penalDue);
  });
});

describe('ES-828 POST /loans/repayment is retired', () => {
  it('refuses with a clear message and posts nothing', async () => {
    const repayment: any = { recordLoanRepayment: jest.fn() };
    const ctrl: any = Object.create(LoanV2Controller.prototype);
    ctrl.loanRepaymentService = repayment;
    await expect(ctrl.recordLoanRepayment()).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.recordLoanRepayment()).rejects.toThrow(/no longer posted directly/);
    expect(repayment.recordLoanRepayment).not.toHaveBeenCalled();
  });
});
