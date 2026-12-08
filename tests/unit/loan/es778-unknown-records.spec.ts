import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LoanReagreementService } from '../../../src/modules/loan/services-v2/reagreement/loan-reagreement.service';
import { LoanReagreementController } from '../../../src/modules/loan/loan-reagreement.controller';

// ES-778: unknown records and empty bodies used to answer 200 ([] / null / a validation report).
const build = (rows: any[]) => {
  const svc: any = Object.create(LoanReagreementService.prototype);
  svc.rowSelect = 'r.*';
  svc.dataSource = { query: jest.fn(async () => rows) };
  return svc as { getLog: LoanReagreementService['getLog']; getById: LoanReagreementService['getById']; dataSource: { query: jest.Mock } };
};

describe('ES-778 re-agreement log', () => {
  it('log of an unknown re-agreement is a 404, not an empty list', async () => {
    const svc = build([]);
    await expect(svc.getLog('99999999')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('log of a known re-agreement still returns its events', async () => {
    const svc = build([{ id: 28 }]);
    await expect(svc.getLog('28')).resolves.toEqual([{ id: 28 }]);
  });

  it.each(['abc', '1; drop table x', '', '-1', '1.5', '9'.repeat(30)])('a non-numeric id (%p) is a clean 400 and never reaches the database', async (id) => {
    const svc = build([]);
    await expect(svc.getLog(id)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.getById(id)).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.dataSource.query).not.toHaveBeenCalled();
  });
});

describe('ES-778 quote body', () => {
  const ctl = (buildQuote: jest.Mock) => new LoanReagreementController({ buildQuote } as any);

  it.each([undefined, null, {}, { mbno: '1' }, { loancaseno: '2' }, { mbno: ' ', loancaseno: '2' }, 'text'])('body %p is a 400 and no quote is built', (body) => {
    const buildQuote = jest.fn();
    expect(() => ctl(buildQuote).quote(body as any)).toThrow(BadRequestException);
    expect(buildQuote).not.toHaveBeenCalled();
  });

  it('a full body still builds the quote (an unknown case stays a 200 validation report for the windows)', () => {
    const buildQuote = jest.fn().mockReturnValue({ valid: false, errors: [{ field: 'loan', code: 'NOT_FOUND' }] });
    const out: any = ctl(buildQuote).quote({ mbno: '1', loancaseno: 'NOPE', newInstallments: 12, newRate: 10 });
    expect(out.valid).toBe(false);
    expect(buildQuote).toHaveBeenCalledWith(expect.objectContaining({ mbno: '1', loancaseno: 'NOPE', newInstallments: 12, newRate: 10 }), expect.anything());
  });
});
