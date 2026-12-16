import { BadRequestException } from '@nestjs/common';
import { assertOneOpenLoanType } from '../../../src/modules/loan/services-v2/loan-case-pick';
import {
  captureLoanMonthEndAtDayEnd, writeLoanMonthEndSnapshot, LoanMonthEndService,
} from '../../../src/modules/loan/services-v2/loan-month-end.service';
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';
import { LoanQueryService } from '../../../src/modules/loan/services-v2/loan-query.service';

describe('ES-943 month-end loan snapshot', () => {
  const makeQuery = () => {
    const calls: Array<{ sql: string; params?: any[] }> = [];
    const query = jest.fn(async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      if (/FROM loan_master/.test(sql)) return [{ mbno: '1', emergency_balance: '100', regular_balance: '200' }];
      return [];
    });
    return { query, calls };
  };

  it('Day End captures only on the last day of the month, for that month', async () => {
    const mid = makeQuery();
    const r1 = await captureLoanMonthEndAtDayEnd(mid.query, new Date(2026, 7, 26), 5);
    expect(r1.skipped).toBe(true);
    expect(mid.query).not.toHaveBeenCalled();

    const last = makeQuery();
    const r2 = await captureLoanMonthEndAtDayEnd(last.query, new Date(2026, 7, 31), 6);
    expect(r2).toMatchObject({ skipped: false, month: 8, year: 2026, captured: 1 });
    const insert = last.calls.find(c => /INSERT INTO loan_monthly_balance/.test(c.sql))!;
    expect(insert.params).toEqual(['1', 8, 2026, 200, 100]);
  });

  it('writes an audit row with the source and process id', async () => {
    const { query, calls } = makeQuery();
    await captureLoanMonthEndAtDayEnd(query, new Date(2026, 11, 31), 9);
    const audit = calls.find(c => /INSERT INTO loan_month_end_audit/.test(c.sql))!;
    expect(audit.params).toEqual([12, 2026, 1, 'DAY_END', 'day-end', 9]);
    expect(calls.some(c => /CREATE TABLE IF NOT EXISTS loan_month_end_audit/.test(c.sql))).toBe(true);
  });

  it('is safe to run twice: upsert plus zeroing of members repaid in between', async () => {
    const { query, calls } = makeQuery();
    await writeLoanMonthEndSnapshot(query, 8, 2026, { source: 'MANUAL', runBy: 'a' });
    await writeLoanMonthEndSnapshot(query, 8, 2026, { source: 'MANUAL', runBy: 'a' });
    expect(calls.filter(c => /ON CONFLICT \(mbno, snapshot_month, snapshot_year\) DO UPDATE/.test(c.sql))).toHaveLength(2);
    expect(calls.filter(c => /SET regular_loan_balance = 0/.test(c.sql))).toHaveLength(2);
  });

  it('refuses a month outside 1-12', async () => {
    const { query } = makeQuery();
    await expect(writeLoanMonthEndSnapshot(query, 13, 2026, { source: 'MANUAL' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the manual door records who ran it, in one transaction', async () => {
    const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: jest.fn(async (sql: string) => (/FROM loan_master/.test(sql) ? [] : [])) };
    const svc = new LoanMonthEndService({ createQueryRunner: () => qr } as any);
    const r = await svc.captureMonthEndSnapshot(8, 2026, 'akshay');
    expect(r.success).toBe(true);
    expect(qr.commitTransaction).toHaveBeenCalled();
    const audit = qr.query.mock.calls.find((c: any[]) => /INSERT INTO loan_month_end_audit/.test(c[0]));
    expect(audit[1]).toEqual([8, 2026, 0, 'MANUAL', 'akshay', null]);
  });
});

describe('ES-945 loan type for a member with two loans under one case number', () => {
  const alnClosed = { mbno: '30001358', loantype: 'ALN', balance: '0' };
  const rlnOpen = { mbno: '30001358', loantype: 'RLN', balance: '13524' };

  it('400 when both loan types are open and no loan type is given', () => {
    expect(() => assertOneOpenLoanType([rlnOpen, { ...alnClosed, balance: '500' }], '2', '30001358'))
      .toThrow(/exists under more than one loan type for member 30001358; the loan type is required/);
  });

  it('no error when one is closed, when a loan type is given, or when no member is given', () => {
    expect(() => assertOneOpenLoanType([rlnOpen, alnClosed], '2', '30001358')).not.toThrow();
    expect(() => assertOneOpenLoanType([rlnOpen, { ...alnClosed, balance: '500' }], '2', '30001358', 'RLN')).not.toThrow();
    expect(() => assertOneOpenLoanType([rlnOpen, { ...alnClosed, balance: '500' }], '2', undefined)).not.toThrow();
  });

  it('the early-closure quote refuses the ambiguous pair and passes loantype into the query', async () => {
    const rows = [rlnOpen, { ...alnClosed, balance: '500' }];
    const dataSource: any = { query: jest.fn(async () => rows) };
    const svc: any = new (LoanRepaymentService as any)(dataSource);
    await expect(svc.calculateEarlyClosure('2', undefined, 0, true, '30001358')).rejects.toBeInstanceOf(BadRequestException);

    const one = [rlnOpen];
    dataSource.query = jest.fn(async (_s: string, p: any[]) => (p.length === 3 ? one : []));
    await svc.calculateEarlyClosure('2', new Date('2026-08-26'), 0, true, '30001358', false, false, 'RLN').catch(() => undefined);
    expect(dataSource.query.mock.calls[0][1]).toEqual(['2', '30001358', 'RLN']);
    expect(dataSource.query.mock.calls[0][0]).toMatch(/ORDER BY/);
  });

  it('master, emi-schedule and repayment-summary answer the same 400', async () => {
    const both = [rlnOpen, { ...alnClosed, balance: '500' }];
    const ds: any = { query: jest.fn(async () => both.map(r => ({ ...r, current_balance: r.balance }))) };
    const q: any = new (LoanQueryService as any)(ds, {} as any);
    await expect(q.getMemberLoanFromMaster('2', '30001358')).rejects.toBeInstanceOf(BadRequestException);
    await expect(q.getEmiScheduleFromMaster('2', { mbno: '30001358' })).rejects.toBeInstanceOf(BadRequestException);
    const r: any = new (LoanRepaymentService as any)(ds);
    await expect(r.getLoanRepaymentSummary('2', '30001358')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('payroll-lag refund refuses the ambiguous pair too', async () => {
    const ds: any = { query: jest.fn(async () => [rlnOpen, { ...alnClosed, balance: '500' }]) };
    const r: any = new (LoanRepaymentService as any)(ds);
    await expect(r.recordPayrollLagRefundForLoan('2', '30001358', { principal: 10 })).rejects.toBeInstanceOf(BadRequestException);
  });
});
