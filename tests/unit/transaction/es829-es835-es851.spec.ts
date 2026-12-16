import { PassTransactionService } from '../../../src/modules/transaction/services-v2/pass-transaction.service';
import { memberBalanceColumn } from '../../../src/modules/shared/utils/member-balance-columns';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';

const svc: any = Object.create(PassTransactionService.prototype);

describe('ES-835 MD / MD1 move the stored FRS balance', () => {
  it('Pass maps L1002 (acc type MD) and L1045 (MD1) to frsbalance', () => {
    expect(svc.getBalanceColumn('L1002')).toEqual({ col: 'frsbalance', type: 'LIABILITY' });
    expect(svc.getBalanceColumn('L1045')).toEqual({ col: 'frsbalance', type: 'LIABILITY' });
    expect(svc.movesMemberBalance('L1002', 'MD')).toBe(true);
    expect(svc.movesMemberBalance('L1045', 'MD1')).toBe(true);
    expect(svc.movesMemberBalance('L1002', 'JV')).toBe(false); // old untagged rows never moved it
  });
  it('the shared map agrees', () => {
    expect(memberBalanceColumn('L1002', 'MD')).toEqual({ col: 'frsbalance', type: 'LIABILITY' });
    expect(memberBalanceColumn('L1045', 'MD1')).toEqual({ col: 'frsbalance', type: 'LIABILITY' });
    expect(memberBalanceColumn('L1045', 'MD')).toBeNull();
  });
});

describe('ES-829 an empty asOfDate means the working date, not the PC clock', () => {
  const ctrl: any = Object.create(LoanV2Controller.prototype);
  it('preview, hold, position and due-status pass undefined when no date is sent', async () => {
    const hold = { preview: jest.fn(async () => ({})), create: jest.fn(async () => ({})) };
    const due = jest.fn(async () => ({}));
    const pos = jest.fn(async () => ({}));
    ctrl.repaymentHold = hold; ctrl.loanRepaymentService = { getDueStatus: due }; ctrl.loanPositionService = { getPosition: pos };
    await ctrl.previewRepayment({ mbno: '5', loancaseno: '7', amount: 10 });
    expect((hold.preview.mock.calls[0] as any[])[0].asOfDate).toBeUndefined();
    await ctrl.holdRepayment({ mbno: '5', loancaseno: '7', amount: 10 }, {});
    expect((hold.create.mock.calls[0] as any[])[0].asOfDate).toBeUndefined();
    await ctrl.getDueStatus('7', undefined, '5', 'RLN');
    expect((due.mock.calls[0] as any[])[1]).toBeUndefined();
    await ctrl.getLoanPosition('5', '7', 'RLN', undefined);
    expect((pos.mock.calls[0] as any[])[3]).toBeUndefined();
  });
  it('a date that is sent is still honoured outside production', async () => {
    const due = jest.fn(async () => ({}));
    ctrl.loanRepaymentService = { getDueStatus: due };
    await ctrl.getDueStatus('7', '2026-08-26', '5', 'RLN');
    expect((due.mock.calls[0] as any[])[1]).toBeInstanceOf(Date);
  });
});
