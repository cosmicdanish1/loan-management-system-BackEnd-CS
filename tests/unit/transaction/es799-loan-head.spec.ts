import {
  principalHeadForLoanType, wrongLoanLineHead, REGULAR_LOAN_HEAD, EMERGENCY_LOAN_HEAD,
} from '../../../src/modules/loan/loan-interest-heads';

// ES-799: the loan principal is debited to the head of the loan type, never to a head the client sent.

describe('ES-799 principalHeadForLoanType', () => {
  it('regular loan = A1002, every other loan type = A1047', () => {
    expect(REGULAR_LOAN_HEAD).toBe('A1002');
    expect(EMERGENCY_LOAN_HEAD).toBe('A1047');
    expect(principalHeadForLoanType('RLN')).toBe('A1002');
    expect(principalHeadForLoanType(' rln ')).toBe('A1002');
    for (const t of ['ALN', 'ELN', 'EMR', 'X', '', null, undefined]) expect(principalHeadForLoanType(t as any)).toBe('A1047');
  });
});

describe('ES-799 wrongLoanLineHead', () => {
  it('accepts a missing head or the loan-type head (any case, with spaces)', () => {
    for (const code of [undefined, null, '', '  ', 'A1002', ' a1002 ']) expect(wrongLoanLineHead(code, 'RLN')).toBeNull();
    for (const code of [undefined, 'A1047', 'a1047']) expect(wrongLoanLineHead(code, 'ALN')).toBeNull();
  });
  it('returns the offending head for an expense head, the other loan head, cash or anything else', () => {
    expect(wrongLoanLineHead('E1018', 'RLN')).toBe('E1018');
    expect(wrongLoanLineHead(' e1018 ', 'RLN')).toBe('E1018');
    expect(wrongLoanLineHead('A1047', 'RLN')).toBe('A1047');
    expect(wrongLoanLineHead('A1002', 'ALN')).toBe('A1002');
    expect(wrongLoanLineHead('A1001', 'RLN')).toBe('A1001');
  });
});

describe('ES-799 Pass refuses a loan line staged to the wrong head', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../../../src/modules/transaction/services-v2/pass-transaction.service.ts'), 'utf8');
  const loanBranch = src.slice(src.indexOf('// Post Breakdown for Loan'), src.indexOf('// ==================== GENERIC POSTING LOGIC'));

  it('the head posted comes from the loan type, not from the staged line', () => {
    expect(loanBranch).toContain('const headCode = principalHeadForLoanType(loan.loantype);');
    expect(loanBranch).not.toMatch(/const headCode = detail\.code/);
  });
  it('a staged line with another head is refused before anything is written for it', () => {
    const check = loanBranch.indexOf('wrongLoanLineHead(detail.code, loan.loantype)');
    expect(check).toBeGreaterThan(0);
    expect(loanBranch.slice(check, check + 400)).toContain('throw new BadRequestException');
    expect(check).toBeLessThan(loanBranch.indexOf('INSERT INTO ledger', check));
    expect(loanBranch).toContain('Reject (delete) the voucher and create it again');
  });
  it('the Receipt-line and share / RD deduction handling above it is untouched', () => {
    expect(loanBranch).toContain('deductionHeadCodes.has(String(detail.code');
    expect(loanBranch.indexOf("String(detail.trans_type ?? '').toUpperCase() === 'R'")).toBeLessThan(loanBranch.indexOf('principalHeadForLoanType'));
  });
});
