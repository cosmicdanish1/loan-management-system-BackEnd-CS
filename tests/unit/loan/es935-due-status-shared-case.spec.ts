import { BadRequestException } from '@nestjs/common';
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';

// ES-935: getDueStatus accepts member + loan type so a case number shared by two members is no longer ambiguous.
describe('LoanRepaymentService.getDueStatus with a shared case number (ES-935)', () => {
  const loanOf = (mbno: string) => ({ mbno, loantype: 'RLN', loan_amt: '1000', balance: '1000', instal_amt: '100', no_of_instal: 10 });
  let calls: Array<{ sql: string; params: any[] }>;
  let svc: any;

  beforeEach(() => {
    calls = [];
    const all = [loanOf('1'), loanOf('2')];
    const dataSource: any = {
      query: jest.fn(async (sql: string, params: any[]) => {
        calls.push({ sql, params });
        const [, mb, lt] = params;
        return all.filter(l => (!mb || l.mbno === mb) && (!lt || l.loantype === lt));
      }),
      createQueryRunner: jest.fn(() => ({ connect: jest.fn(), release: jest.fn(), query: jest.fn(async () => []) })),
    };
    svc = new (LoanRepaymentService as any)(dataSource);
    svc.getInstallmentStatus = jest.fn(async () => []);
    svc.getCurrentScheduleVersion = jest.fn(async () => null);
    svc.getRbScheduleTotals = jest.fn(async () => ({ totalRBInterestFullSchedule: 0, hasRbSchedule: false }));
  });

  it('still refuses a shared case number when only the case number is given', async () => {
    await expect(svc.getDueStatus('SHARED', new Date('2026-08-26'))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers for the one loan picked by member + loan type', async () => {
    const r = await svc.getDueStatus('SHARED', new Date('2026-08-26'), { mbno: '2', loantype: 'RLN' });
    expect(r.loanCaseNo).toBe('SHARED');
    expect(calls[0].params).toEqual(['SHARED', '2', 'RLN']);
    expect(svc.getInstallmentStatus.mock.calls[0][2].mbno).toBe('2');
  });
});
