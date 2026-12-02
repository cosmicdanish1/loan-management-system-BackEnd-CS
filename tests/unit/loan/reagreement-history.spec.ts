import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LoanReagreementService } from '../../../src/modules/loan/services-v2/reagreement/loan-reagreement.service';

// 12.9 Loan Re-agreement History: the read-only chain of cases and re-agreements around one loan.
// The service has many collaborators; history() only needs the data source, so the instance is built without a constructor.
const build = (router: (sql: string, params?: any[]) => any) => {
  const svc: any = Object.create(LoanReagreementService.prototype);
  svc.rowSelect = 'r.*';
  svc.dataSource = { query: jest.fn(async (sql: string, params?: any[]) => router(String(sql), params)) };
  svc.toDto = (r: any) => ({ id: r.id, status: r.status, oldCaseNo: String(r.old_loancaseno), newCaseNo: String(r.new_loancaseno) });
  return svc as { history: LoanReagreementService['history']; dataSource: { query: jest.Mock } };
};

const LOAN = { case_no: '889295', loantype: 'RLN', loan_amt: '200000', balance: '200000', rate: '12', no_of_instal: 60, instal_amt: '3333.33', payment_date: '2026-11-20', into_case: null };

describe('LoanReagreementService.history', () => {
  it('a loan that was never re-agreed has one case and no re-agreements', async () => {
    const svc = build(sql => (/FROM loan_reagreements/.test(sql) ? [] : /FROM loan_master/.test(sql) ? [LOAN] : []));
    const h: any = await svc.history('610031566', '889295');
    expect(h.mbno).toBe('610031566');
    expect(h.rootCaseNo).toBe('889295');
    expect(h.cases).toEqual([{ caseNo: '889295', loanType: 'RLN', loanAmount: 200000, balance: 200000, rate: 12, installments: 60, startDate: '2026-11-20', closedIntoCaseNo: null }]);
    expect(h.reagreements).toEqual([]);
  });

  it('walks a passed re-agreement from the old case forward to the new one', async () => {
    const re = { id: 7, status: 'PASSED', old_loancaseno: 3199, new_loancaseno: 889295, created_at: '2026-11-20' };
    const svc = build(sql => (/FROM loan_reagreements/.test(sql) ? [re]
      : /FROM loan_master/.test(sql) ? [{ ...LOAN, case_no: '3199' }, LOAN]
      : []));
    const h: any = await svc.history('610031566', '889295');
    expect(h.rootCaseNo).toBe('3199'); // asked for the new case, walked back to the original
    expect(h.cases.map((c: any) => c.caseNo)).toEqual(['3199', '889295']);
    expect(h.reagreements).toHaveLength(1);
    expect(h.reagreements[0]).toMatchObject({ id: 7, status: 'PASSED', oldCaseNo: '3199', newCaseNo: '889295' });
  });

  it('a cancelled re-agreement does not move the root', async () => {
    const re = { id: 8, status: 'CANCELLED', old_loancaseno: 3199, new_loancaseno: 889295, created_at: '2026-11-20' };
    const svc = build(sql => (/FROM loan_reagreements/.test(sql) ? [re] : /FROM loan_master/.test(sql) ? [LOAN] : []));
    const h: any = await svc.history('610031566', '889295');
    expect(h.rootCaseNo).toBe('889295');
  });

  it('a loan that exists nowhere is a 404, not a one-line history', async () => {
    const svc = build(() => []);
    await expect(svc.history('999', '1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a non-numeric member or case is a 400 and nothing is queried', async () => {
    const svc = build(() => []);
    for (const [m, c] of [['abc', '1'], ['1', 'x'], ['', '1'], ['1', ''], ["1'; DROP", '1']]) {
      await expect(svc.history(m, c)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(svc.dataSource.query).not.toHaveBeenCalled();
  });

  it('the loan type narrows the lookup with a bound parameter', async () => {
    const svc = build(sql => (/FROM loan_master/.test(sql) ? [LOAN] : []));
    await svc.history('610031566', '889295', 'RLN');
    const first = svc.dataSource.query.mock.calls[0];
    expect(String(first[0])).toContain('r.loantype = $2');
    expect(first[1]).toEqual(['610031566', 'RLN']);
  });
});
