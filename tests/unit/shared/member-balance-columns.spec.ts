import { memberBalanceColumn, movedBalance } from '../../../src/modules/shared/utils/member-balance-columns';

describe('member balance columns (same mapping as journals in Pass Transactions)', () => {
  it('loan heads, RD/CD and Share have a column; every other head has none', () => {
    expect(memberBalanceColumn('A1047')).toEqual({ col: 'emergency_loan_balance', type: 'ASSET' });
    expect(memberBalanceColumn('a1002')).toEqual({ col: 'regularloan', type: 'ASSET' });
    expect(memberBalanceColumn('L1004', 'CD')).toEqual({ col: 'compulsory_deposit', type: 'LIABILITY' });
    expect(memberBalanceColumn('L1001', 'SHR')).toEqual({ col: 'shares', type: 'LIABILITY' });
    expect(memberBalanceColumn('L1003', 'OTH')).toBeNull();
    expect(memberBalanceColumn('', 'CD')).toBeNull();
  });

  it('RD/CD and Share lines move the column only when tagged CD / SHR (old untagged rows never did)', () => {
    expect(memberBalanceColumn('L1004', 'OTH')).toBeNull();
    expect(memberBalanceColumn('L1004')).toBeNull();
    expect(memberBalanceColumn('L1001', 'CD')).toBeNull();
  });

  it('a liability grows on CR and shrinks on DR; an asset the other way round; paise are kept', () => {
    const cd = memberBalanceColumn('L1004', 'CD')!;
    const ln = memberBalanceColumn('A1002')!;
    expect(movedBalance(100, cd, 'CR', 50.255)).toBe(150.26);
    expect(movedBalance(100, cd, 'DR', 40)).toBe(60);
    expect(movedBalance(1000, ln, 'DR', 200)).toBe(1200);
    expect(movedBalance(1000, ln, 'CR', 200)).toBe(800);
  });
});
