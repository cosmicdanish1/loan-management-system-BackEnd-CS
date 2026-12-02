// Loan Payment route: the voucher is recorded under the signed-in user, never a name sent by the client (ES-464).
import { TransactionV2Controller } from '../../../src/modules/transaction/transaction-v2.controller';

describe('transaction controller: loan-voucher', () => {
  const mk = () => {
    const voucher = { generateLoanVoucher: jest.fn().mockResolvedValue({ success: true }) };
    return { voucher, ctl: new TransactionV2Controller(voucher as any, {} as any) };
  };

  it('uses the signed-in user and ignores createdBy in the body', async () => {
    const { ctl, voucher } = mk();
    await ctl.generateLoanVoucher({ loanCaseNo: 7, createdBy: 'someone-else' }, { user: { username: 'clerk1' } });
    expect(voucher.generateLoanVoucher).toHaveBeenCalledWith({ loanCaseNo: 7, createdBy: 'clerk1' });
  });

  it('with no signed-in user the voucher is recorded as SYSTEM, not as the name sent', async () => {
    const { ctl, voucher } = mk();
    await ctl.generateLoanVoucher({ loanCaseNo: 7, createdBy: 'admin' }, {});
    expect(voucher.generateLoanVoucher.mock.calls[0][0].createdBy).toBe('SYSTEM');
  });

  it('an empty body does not crash the route', async () => {
    const { ctl, voucher } = mk();
    await ctl.generateLoanVoucher(undefined as any, { user: { username: 'clerk1' } });
    expect(voucher.generateLoanVoucher).toHaveBeenCalledWith({ createdBy: 'clerk1' });
  });
});
