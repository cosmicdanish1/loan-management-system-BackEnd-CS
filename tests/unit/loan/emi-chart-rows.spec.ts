import { buildInstalmentPlan } from '../../../src/modules/loan/services-v2/emi-chart-rows.util';
import { calculateConstantEmi } from '../../../src/modules/loan/services-v2/loan-rb-schedule.util';
import { LoanQueryService } from '../../../src/modules/loan/services-v2/loan-query.service';

const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe('emi chart: instalments as the society bills them', () => {
  it('equal principal each month and constant interest, ending exactly at zero (loan with a frozen schedule)', () => {
    const e = calculateConstantEmi(1000000, 12, 50, new Date('2026-03-03'));
    const rows = buildInstalmentPlan({ loanAmt: 1000000, n: 50, instalAmt: e.constantEMI, monthlyPrincipal: e.monthlyPrincipal, hasVersion: true });
    expect(rows).toHaveLength(50);
    expect(rows[0]).toMatchObject({ no: 1, opening: 1000000, principal: 20000 });
    expect(rows[0]!.interest).toBeCloseTo(e.monthlyInterestForEMI, 2);
    expect(rows[0]!.emi).toBeCloseTo(e.constantEMI, 2);
    expect(rows[49]!.closing).toBe(0);
    expect(sum(rows.map((r) => r.principal))).toBe(1000000);
    expect(new Set(rows.slice(0, 49).map((r) => r.emi)).size).toBe(1);
  });

  it('the old annuity result is gone: principal is not halved and the balance does not stop short', () => {
    const rows = buildInstalmentPlan({ loanAmt: 1000000, n: 50, instalAmt: 30000, monthlyPrincipal: 20000, hasVersion: true });
    expect(rows[0]!.principal).toBe(20000);
    expect(rows[0]!.interest).toBe(10000);
    expect(rows[49]!.closing).toBe(0);
  });

  it('the last principal is what is really left, so an uneven loan adds up exactly', () => {
    const rows = buildInstalmentPlan({ loanAmt: 100000, n: 3, instalAmt: 34000, monthlyPrincipal: 33333.33, hasVersion: true });
    expect(rows.map((r) => r.principal)).toEqual([33333.33, 33333.33, 33333.34]);
    expect(sum(rows.map((r) => r.principal))).toBe(100000);
  });

  it('an old loan without a version: instal_amt equal to the principal share means no interest', () => {
    const rows = buildInstalmentPlan({ loanAmt: 200000, n: 60, instalAmt: 3333.33, hasVersion: false });
    expect(rows[0]).toMatchObject({ principal: 3333.33, interest: 0 });
    expect(rows[0]!.emi).toBe(3333.33);
    expect(rows[59]!.closing).toBe(0);
  });

  it('an old loan without a version: interest hidden in instal_amt is spread evenly', () => {
    const rows = buildInstalmentPlan({ loanAmt: 1000000, n: 50, instalAmt: 30000, hasVersion: false });
    expect(rows[10]!.interest).toBe(10000);
    expect(rows[10]!.emi).toBe(30000);
  });

  it('an old loan without a version that has its own reducing-balance schedule keeps that interest', () => {
    const rb = new Map([[1, 500], [2, 400], [3, 300]]);
    const rows = buildInstalmentPlan({ loanAmt: 3000, n: 3, instalAmt: 1200, hasVersion: false, rbInterestByNo: rb });
    expect(rows.map((r) => r.interest)).toEqual([500, 400, 300]);
    expect(rows.map((r) => r.emi)).toEqual([1500, 1400, 1300]);
  });

  it('refuses nothing silly: no instalments or no loan amount gives no rows', () => {
    expect(buildInstalmentPlan({ loanAmt: 1000, n: 0, instalAmt: 100, hasVersion: false })).toEqual([]);
    expect(buildInstalmentPlan({ loanAmt: 0, n: 5, instalAmt: 100, hasVersion: false })).toEqual([]);
  });
});

describe('loan/LoanQueryService.getEmiScheduleFromMaster uses the society split', () => {
  const loan = (o: any = {}) => ({ loancaseno: '9', mbno: '5', loantype: 'RLN', loan_amt: '120000', rate: '12', no_of_instal: '12', instal_amt: '12000',
    payment_date: '2020-01-01', gracedays: '5', balance: '120000', member_name: 'A', ...o });
  const run = async (lm: any, version: any | null, paid = 0) => {
    const ds: any = { query: jest.fn(async (s: string) =>
      /FROM loan_master/.test(s) ? [lm] : /loan_schedule_versions/.test(s) ? (version ? [version] : []) : /loan_rb_schedule/.test(s) ? [] : /loan_repayment_ledger/.test(s) ? [{ principal_paid: String(paid) }] : []) };
    return (await new LoanQueryService(ds, {} as any).getEmiScheduleFromMaster('9')) as any;
  };

  it('a loan with a schedule version: 10000 principal + 2000 interest every month, balance down to zero', async () => {
    const r = await run(loan(), { first_due_month: '2020-02-01', opening_principal: '120000', monthly_principal: '10000', installment_count: '12', monthly_installment: '12000' });
    const s = r.schedule;
    expect(s[0]).toMatchObject({ principalAmount: 10000, interestAmount: 2000, emiAmount: 12000, balance: 110000 });
    expect(s[11].balance).toBe(0);
    expect(s.reduce((a: number, x: any) => a + x.principalAmount, 0)).toBe(120000);
  });

  it('a principal payment covers one instalment, not two (it used to count double)', async () => {
    const r = await run(loan(), { first_due_month: '2020-02-01', opening_principal: '120000', monthly_principal: '10000', installment_count: '12', monthly_installment: '12000' }, 10000);
    expect(r.schedule.filter((x: any) => x.status === 'Paid')).toHaveLength(1);
    expect(r.summary.paidInstallments).toBe(1);
  });

  it('an old loan without a version whose instal_amt is only the principal share shows no interest', async () => {
    const r = await run(loan({ instal_amt: '10000' }), null);
    expect(r.schedule[0]).toMatchObject({ principalAmount: 10000, interestAmount: 0, emiAmount: 10000 });
    expect(r.schedule[11].balance).toBe(0);
  });
});
