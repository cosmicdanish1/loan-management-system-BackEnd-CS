import { MemberCrudService } from '../../../src/modules/member/services-v2/member-crud.service';
import { MemberLookupService } from '../../../src/modules/member/services-v2/member-lookup.service';
import { isCashOrBankHead, isLoanHead } from '../../../src/modules/transaction/services-v2/journal-transfer.service';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';

// ---- member save (ES-883, ES-885, ES-886) ----
function mkMember(existingRow: any | null, opts: { dupAadhaar?: boolean; officeOk?: boolean } = {}) {
  const calls: any[] = [];
  const query = jest.fn(async (sql: string, p?: any[]) => {
    calls.push([sql, p]);
    if (/SELECT \* FROM member_master WHERE mbno/.test(sql)) return existingRow ? [existingRow] : [];
    if (/SELECT 1 FROM division_master WHERE officeno::text = \$1 LIMIT 1/.test(sql)) return opts.officeOk === false ? [] : [{ x: 1 }];
    if (/upper\(btrim\(aadharno\)\)/.test(sql)) return opts.dupAadhaar ? [{ mbno: 77 }] : [];
    if (/UPDATE member_master/.test(sql)) return [[{ mbno: existingRow?.mbno }], 1];
    return [];
  });
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query, isTransactionActive: true };
  const ds: any = { query, createQueryRunner: jest.fn(() => qr) };
  const repo: any = { findOne: jest.fn().mockResolvedValue(null) };
  const sys: any = { getConfigValue: jest.fn(async () => 0) };
  const svc: any = new MemberCrudService(repo, repo, ds, {} as any, sys, { setMonthlyAmount: jest.fn() } as any);
  return { svc, calls };
}
const stored = { mbno: '990042490', f_name: 'HUNT', m_name: 'M', l_name: 'L', dob: '1990-01-01', nominee_name: 'N', aadharno: '111122223333',
  phoneno: '9876543210', wingno: '1', officeno: 1, isactive: 'Y', flg_retire: 'N', basic_pay: 1000, memb_date: '2020-01-01', share_amount: 500, compulsory_deposit: 200 };

describe('ES-885 partial save keeps unsent fields', () => {
  it('a body with only f_name and officeno does not blank the stored member', async () => {
    const { svc, calls } = mkMember(stored);
    await svc.saveMemberMaster({ mbno: '990042490', f_name: 'HUNTFD', officeno: 1 });
    const upd = calls.find((c) => /UPDATE member_master/.test(c[0]));
    expect(upd).toBeTruthy();
    const p = upd[1];
    expect(p[2]).toBe('HUNTFD');   // f_name sent
    expect(p[3]).toBe('M');        // m_name kept
    expect(p[12]).toBe('1990-01-01'); // dob kept
    expect(p[16]).toBe('N');       // nominee_name kept
    expect(p[26]).toBe('Y');       // isactive kept
    expect(p[35]).toBe(200);       // compulsory_deposit kept, not reset to 0
    expect(p[36]).toBe(500);   // share_amount kept
  });
});

describe('ES-883 Active switch', () => {
  it('refuses an isactive change and points to Member Status', async () => {
    const { svc } = mkMember(stored);
    await expect(svc.saveMemberMaster({ ...stored, isactive: 'N' })).rejects.toMatchObject({ response: { errors: expect.arrayContaining([expect.objectContaining({ code: 'USE_MEMBER_STATUS' })]) } });
  });
  it('the same flag sent again is fine', async () => {
    const { svc } = mkMember(stored);
    await expect(svc.saveMemberMaster({ ...stored, isactive: 'Y' })).resolves.toBeDefined();
  });
});

describe('ES-886 field validation', () => {
  it('refuses a free-text active flag', async () => {
    const { svc } = mkMember(null);
    await expect(svc.saveMemberMaster({ f_name: 'A', officeno: 1, isactive: 'X' })).rejects.toThrow();
  });
  it('refuses an office that does not exist', async () => {
    const { svc } = mkMember(null, { officeOk: false });
    await expect(svc.saveMemberMaster({ f_name: 'A', officeno: 99999, isactive: 'Y' })).rejects.toMatchObject({ response: { errors: expect.arrayContaining([expect.objectContaining({ code: 'OFFICE_UNKNOWN' })]) } });
  });
  it('refuses an Aadhaar already held by another member, and an all-zero one', async () => {
    const dup = mkMember(null, { dupAadhaar: true });
    await expect(dup.svc.saveMemberMaster({ f_name: 'A', officeno: 1, isactive: 'Y', aadharno: '111122223333' })).rejects.toMatchObject({ response: { errors: expect.arrayContaining([expect.objectContaining({ code: 'FIELD_DUPLICATE' })]) } });
    const zero = mkMember(null);
    await expect(zero.svc.saveMemberMaster({ f_name: 'A', officeno: 1, isactive: 'Y', aadharno: '000000000000' })).rejects.toThrow();
  });
  it('a 10-digit mobile must start with 6-9', async () => {
    const { svc } = mkMember(null);
    await expect(svc.saveMemberMaster({ f_name: 'A', officeno: 1, isactive: 'Y', phoneno: '0000000000' })).rejects.toThrow();
  });
});

// ---- lookup (ES-884) ----
describe('ES-884 lookup includeInactive', () => {
  const run = async (flag?: any) => {
    const ds: any = { query: jest.fn().mockResolvedValue([]) };
    await new MemberLookupService(ds).lookupMembers('', 10, 0, undefined, flag);
    return ds.query.mock.calls[0][0] as string;
  };
  it('default list is active only', async () => { expect(await run()).toMatch(/isactive = 'Y'/); });
  it('includeInactive lists every member', async () => { const sql = await run('true'); expect(sql).not.toMatch(/isactive = 'Y'/); });
});

// ---- journal heads (ES-868 / ES-869) ----
describe('ES-868 / ES-869 journal heads', () => {
  it('cash and bank heads are recognised', () => {
    expect(isCashOrBankHead({ code: 'A1001', headtype: 'CINH' })).toBe(true);
    expect(isCashOrBankHead({ code: 'A1013', headtype: 'BANK' })).toBe(true);
    expect(isCashOrBankHead({ code: 'A1053', headtype: 'OTH', parent_code: 'A1007' })).toBe(true);
    expect(isCashOrBankHead({ code: 'E1026', headtype: 'OTH', parent_code: 'E1000' })).toBe(false);
  });
  it('loan heads are recognised', () => {
    expect(isLoanHead({ code: 'A1002', headtype: 'RLN' })).toBe(true);
    expect(isLoanHead({ code: 'A1047', headtype: 'ALN' })).toBe(true);
    expect(isLoanHead({ code: 'L1004', headtype: 'CD' })).toBe(false);
  });
});

// ---- sanction (ES-881) ----
describe('ES-881 re-sanction keeps the approved exception and records who', () => {
  it('stores sanctioned_by, writes a history row, keeps rate + reason when the rates are not re-sent', async () => {
    const calls: any[] = [];
    const ds: any = { query: jest.fn(async (sql: string, p?: any[]) => {
      calls.push([sql, p]);
      if (/FROM loan_pending lp WHERE lp.loancaseno/.test(sql)) return [{ loancaseno: 7, mbno: '5', loantype: 'RLN', applied_amt: 100000, flg_paid: 'N', disbursed: false, app_date: '2026-01-01',
        flg_sanctioned: 'Y', sanctioned_amt: 100000, no_of_instal: 24, rate: 9, penalrate: 15, rate_override_reason: 'hunt exception', rate_override_by: 'bob' }];
      if (/UPDATE loan_pending/.test(sql)) return [[{ loancaseno: 7 }], 1];
      return [];
    }) };
    const re: any = { isReagreementCase: jest.fn().mockResolvedValue(false) };
    const svc: any = new LoanSanctionService(ds, re);
    svc.assertWithinCardLimits = jest.fn().mockResolvedValue(undefined);
    svc.getRateDefaults = jest.fn().mockResolvedValue({ rate: 12, penalRate: 18 });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await svc.updateLoanSanction('7', { sanctionedAmount: 60000, noOfInstallments: 12 }, 'alice');
    expect(calls.some((c) => /INSERT INTO loan_sanction_history/.test(c[0]))).toBe(true);
    const upd = calls.find((c) => /UPDATE loan_pending/.test(c[0]));
    expect(upd[0]).toMatch(/sanctioned_by = \$9/);
    expect(upd[1][4]).toBe(9);
    expect(upd[1][6]).toBe('hunt exception');
    expect(upd[1][7]).toBe('bob');
    expect(upd[1][8]).toBe('alice');
  });
});

// ---- ES-886 duplicate mobile, ES-874 share at joining ----
function mkInsert(opts: { dupPhone?: boolean; existing?: any } = {}) {
  const calls: any[] = [];
  const query = jest.fn(async (sql: string, p?: any[]) => {
    calls.push([sql, p]);
    if (/SELECT \* FROM member_master WHERE mbno/.test(sql)) return opts.existing ? [opts.existing] : [];
    if (/SELECT 1 FROM division_master WHERE officeno::text = \$1 LIMIT 1/.test(sql)) return [{ x: 1 }];
    if (/regexp_replace\(COALESCE\(phoneno/.test(sql)) return opts.dupPhone ? [{ mbno: 55 }] : [];
    if (/MAX\(/.test(sql)) return [{ n: 5 }];
    if (/UPDATE member_balances SET shares/.test(sql)) return [[{ balance: 1000 }], 1];
    if (/INSERT INTO member_master/.test(sql)) return [{ mbno: '900000001' }];
    if (/UPDATE member_master/.test(sql)) return [[{ mbno: opts.existing?.mbno }], 1];
    return [];
  });
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query, isTransactionActive: true };
  const ds: any = { query, createQueryRunner: jest.fn(() => qr) };
  const seq: any = { generateNextMemberNumber: jest.fn().mockResolvedValue('900000001'), getNextVoucherNumber: jest.fn().mockResolvedValue('R00001') };
  const repo: any = { findOne: jest.fn().mockResolvedValue(null) };
  const svc: any = new MemberCrudService(repo, repo, ds, seq, { getConfigValue: jest.fn(async () => 0) } as any, { setMonthlyAmount: jest.fn() } as any);
  return { svc, calls };
}
const newMember = (o: any = {}) => ({ f_name: 'A', officeno: 1, isactive: 'Y', phoneno: '9876543210', ...o });

describe('ES-886 duplicate mobile', () => {
  it('refuses a mobile number already held by another member, with a clear message', async () => {
    const { svc } = mkInsert({ dupPhone: true });
    await expect(svc.saveMemberMaster(newMember())).rejects.toMatchObject({ response: { errors: expect.arrayContaining([expect.objectContaining({ code: 'FIELD_DUPLICATE', message: expect.stringMatching(/already registered to member 55/) })]) } });
  });
  it('an edit that leaves the phone untouched is never blocked by existing duplicate data', async () => {
    const { svc } = mkInsert({ dupPhone: true, existing: { ...stored, phoneno: '9876543210' } });
    await expect(svc.saveMemberMaster({ mbno: '990042490', f_name: 'NEW', officeno: 1 })).resolves.toBeDefined();
  });
  it('a changed phone on an edit is checked', async () => {
    const { svc } = mkInsert({ dupPhone: true, existing: { ...stored, phoneno: '9876543210' } });
    await expect(svc.saveMemberMaster({ mbno: '990042490', f_name: 'NEW', officeno: 1, phoneno: '9123456780' })).rejects.toThrow();
  });
});

describe('ES-874 share amount at joining is posted as money', () => {
  it('a new member with a share amount posts CR L1001 SHR / DR A1001, a cash-book line and the share balance, once', async () => {
    const { svc, calls } = mkInsert();
    await svc.saveMemberMaster(newMember({ share_amount: 1000 }));
    const ledger = calls.filter((c) => /INSERT INTO ledger/.test(c[0]));
    expect(ledger).toHaveLength(2);
    expect(ledger.map((c) => [c[1][3], c[1][2], c[1][5], c[1][6]])).toEqual([['L1001', 'CR', 'SHR', 1000], ['A1001', 'DR', 'CINH', 1000]]);
    expect(calls.filter((c) => /UPDATE member_balances SET shares/.test(c[0]))).toHaveLength(1);
    expect(calls.filter((c) => /INSERT INTO tblcashbook/.test(c[0]))).toHaveLength(1);
    expect(calls.filter((c) => /INSERT INTO vouchers/.test(c[0]) && c[1][2] !== undefined)).toHaveLength(1);
  });
  it('no share amount, no posting', async () => {
    const { svc, calls } = mkInsert();
    await svc.saveMemberMaster(newMember());
    expect(calls.some((c) => /L1001|SET shares/.test(c[0]) && /INSERT INTO ledger|UPDATE member_balances/.test(c[0]))).toBe(false);
  });
  it('an edit never posts a share, even when share_amount is sent (cannot double count)', async () => {
    const { svc, calls } = mkInsert({ existing: stored });
    await svc.saveMemberMaster({ ...stored, share_amount: 9999 });
    expect(calls.some((c) => /INSERT INTO ledger|UPDATE member_balances SET shares|INSERT INTO tblcashbook/.test(c[0]))).toBe(false);
  });
});
