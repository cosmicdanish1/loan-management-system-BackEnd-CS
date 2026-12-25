import { BadRequestException } from '@nestjs/common';
import { of, throwError, lastValueFrom } from 'rxjs';
import { requireCaseNo, normaliseSurety, isRealSurety } from '../../../src/modules/loan/services-v2/case-no.util';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';
import { LoanSuretyService } from '../../../src/modules/loan/services-v2/loan-surety.service';
import { LoanRepaymentHoldService } from '../../../src/modules/loan/services-v2/repayment-hold/loan-repayment-hold.service';
import { LoanEarlyClosureHoldService } from '../../../src/modules/loan/services-v2/early-closure/loan-early-closure-hold.service';
import { assertBankHead } from '../../../src/modules/loan/services-v2/loan-pending-voucher.util';
import { LoanReagreementService } from '../../../src/modules/loan/services-v2/reagreement/loan-reagreement.service';
import { PassTransactionService } from '../../../src/modules/transaction/services-v2/pass-transaction.service';
import { AuthCodeOutcomeInterceptor } from '../../../src/modules/auth/twofa/auth-code-outcome.interceptor';
import { TwoFaService } from '../../../src/modules/auth/twofa/twofa.service';
import * as postingDate from '../../../src/modules/shared/utils/posting-date';

jest.mock('../../../src/modules/shared/utils/posting-date', () => ({
  ...jest.requireActual('../../../src/modules/shared/utils/posting-date'),
  assertPostingDateOpen: jest.fn(),
}));

describe('ES-810 case numbers are validated', () => {
  it.each(['abc', '', '  ', '-3', '0', '1.5', '7; DROP', '99999999999999999999'])('refuses %p', (v) => {
    expect(() => requireCaseNo(v)).toThrow(BadRequestException);
  });
  it.each([['7', '7'], [' 12 ', '12'], [889341, '889341'], ['007', '7']])('accepts %p', (v, out) => {
    expect(requireCaseNo(v)).toBe(out);
  });
  const sanction = () => {
    const ds: any = { query: jest.fn(async () => []) };
    const re: any = { isReagreementCase: jest.fn(), sanction: jest.fn(), getByNewCase: jest.fn() };
    return { svc: new LoanSanctionService(ds, re), ds, re };
  };
  it('Sanction details, update and preview answer 400 and never touch the database', async () => {
    const { svc, ds } = sanction();
    await expect(svc.getLoanDetailsByCaseNo('abc')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.updateLoanSanction('abc', { sanctionedAmount: 1000, noOfInstallments: 12 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.previewSanction('abc', 1000, 12)).rejects.toBeInstanceOf(BadRequestException);
    expect(ds.query).not.toHaveBeenCalled();
  });
});

describe('ES-809 Emergency loan head name', () => {
  it('the head name is "EMERGENCY LOAN" for ALN and every non-regular type, never "LOAN ACCOUNT"', async () => {
    const ds: any = { query: jest.fn(async () => [{ loancaseno: 5, mbno: 1, loantype: 'ALN', h_code: 'A1047', h_name: 'EMERGENCY LOAN' }]) };
    const svc = new LoanSanctionService(ds, { getByNewCase: jest.fn() } as any);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await svc.getLoanDetailsByCaseNo('5');
    const sql: string = ds.query.mock.calls[0][0];
    expect(sql).not.toContain('LOAN ACCOUNT');
    expect(sql).toMatch(/ELSE 'EMERGENCY LOAN'\s+END as h_name/);
    jest.restoreAllMocks();
  });
  it('the unused account-code helper maps ALN to the emergency head A1047 (it said A1048, Election Advance)', () => {
    const svc = new LoanSanctionService({} as any, {} as any);
    expect(svc.getLoanAccountCode('ALN')).toBe('A1047');
    expect(svc.getLoanAccountCode('RLN')).toBe('A1002');
  });
});

describe('ES-812 preview total is what the member pays', () => {
  it('total interest = rounded monthly interest x instalments', async () => {
    const ds: any = { query: jest.fn(async () => [{ loantype: 'RLN', app_date: '2026-12-01', max_amt: 0, max_inst: 0 }]) };
    const svc = new LoanSanctionService(ds, {} as any);
    const r: any = await svc.previewSanction('7', 50000, 12, 12);
    expect(r.totalInterest).toBeCloseTo(r.monthlyInterest * 12, 2);
    expect(Number.isInteger(r.monthlyInterest)).toBe(true); // NEAREST rounding is on by default
  });
});

describe('ES-811 Change Surety: clearing a surety', () => {
  const mk = () => {
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => (/FROM loan_pending/.test(sql) ? [{ mbno: '5', loancaseno: '77', flg_paid: 'N', disbursed: false }] : [{ mbno: '5' }])),
    };
    const ds: any = {
      query: jest.fn(async (sql: string, p?: any[]) => {
        if (/FROM loan_pending/.test(sql)) return [{ mbno: '5' }];
        if (/FROM member_master/.test(sql)) return [{ mbno: String(p![0]), isactive: 'Y', name: 'S' }];
        return [];
      }),
      createQueryRunner: jest.fn(() => qr),
    };
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    return { svc: new LoanSuretyService(ds), ds, qr };
  };
  afterEach(() => jest.restoreAllMocks());

  it.each(['', '0', '00', null, undefined])('%p means "no surety" and is stored as 0, without asking for a member 0', async (blank) => {
    const { svc, ds, qr } = mk();
    await svc.changeLoanSurety('77', { surety1: '8', surety2: blank as any });
    const upd = qr.query.mock.calls.find((c: any[]) => /UPDATE loan_pending/.test(c[0]));
    expect(upd[1]).toEqual(['8', '0', '77']);
    const lookedUp = ds.query.mock.calls.filter((c: any[]) => /FROM member_master/.test(c[0])).map((c: any[]) => c[1][0]);
    expect(lookedUp).toEqual(['8']);
  });
  it('both sureties can be cleared (blank first surety no longer gives "Database Error")', async () => {
    const { svc, qr } = mk();
    await svc.changeLoanSurety('77', { surety1: '', surety2: '' });
    expect(qr.query.mock.calls.find((c: any[]) => /UPDATE loan_pending/.test(c[0]))[1]).toEqual(['0', '0', '77']);
    expect(qr.query.mock.calls.find((c: any[]) => /UPDATE suretymaster/.test(c[0]))[1].slice(0, 2)).toEqual(['0', '0']);
  });
  it('text that is not a member number is a 400', async () => {
    const { svc } = mk();
    await expect(svc.changeLoanSurety('77', { surety1: '8', surety2: 'x1' })).rejects.toBeInstanceOf(BadRequestException);
  });
  it('helpers agree', () => {
    expect(normaliseSurety(' 0 ')).toBe('0');
    expect(isRealSurety('900000122')).toBe(true);
    expect(isRealSurety('')).toBe(false);
  });
});

describe('ES-1027 a refused hold does not use up a voucher number', () => {
  const pendingRunner = () => ({
    query: jest.fn(async (sql: string) => {
      if (/to_regclass/.test(sql)) return [{ ok: true }];
      if (/FROM loan_repayment_holds/.test(sql)) return [{ voucher_no: 'VCH1086' }];
      return [];
    }),
  });

  it('NR Repayment: a second hold on the same loan is refused before any number is taken', async () => {
    const qr: any = { ...pendingRunner(), connect: jest.fn(), startTransaction: jest.fn(), rollbackTransaction: jest.fn(), commitTransaction: jest.fn(), release: jest.fn() };
    const ds: any = {
      createQueryRunner: jest.fn(() => qr),
      query: jest.fn(async (sql: string) => (/FROM loan_master/.test(sql) ? [{ mbno: '5', loantype: 'RLN', balance: 1000 }] : [])),
    };
    const seq: any = { getNextVoucherNumber: jest.fn(async () => 'VCH1087') };
    const svc = new LoanRepaymentHoldService(ds, seq, {} as any);
    (svc as any).ensureTable = jest.fn(async () => undefined);
    await expect(svc.create({ mbno: '5', loancaseno: '77', amount: 100 } as any, 'clerk')).rejects.toThrow(/pending/);
    expect(seq.getNextVoucherNumber).not.toHaveBeenCalled();
  });

  it('Early Closure: a pending voucher on the loan is refused before any number is taken', async () => {
    const run = pendingRunner();
    const ds: any = {
      query: jest.fn(async (sql: string, p?: any[]) => {
        if (/FROM loan_master/.test(sql)) return [{ mbno: '5', loantype: 'RLN', balance: 1000 }];
        return run.query(sql, p);
      }),
    };
    const seq: any = { getNextVoucherNumber: jest.fn(async () => 'VCH1089') };
    const svc = new LoanEarlyClosureHoldService(ds, seq, {} as any, { afterPaymentHooks: [] } as any);
    (svc as any).ensureTable = jest.fn(async () => undefined);
    const spy = jest.spyOn(postingDate, 'resolvePostingDate').mockResolvedValue({ date: '2026-12-10' } as any);
    await expect(svc.create({ mbno: '5', loancaseno: '77' } as any, 'clerk')).rejects.toThrow(/pending/);
    expect(seq.getNextVoucherNumber).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('ES-818 Early Closure by BANK needs a real bank head', () => {
  it('a code that is not a bank head is refused; a bank head passes; blank is refused', async () => {
    const none: any = { query: jest.fn(async () => []) };
    await expect(assertBankHead(none, 'L1004')).rejects.toThrow(/not a bank account head/);
    await expect(assertBankHead(none, '')).rejects.toThrow(/bank head code/);
    const bank: any = { query: jest.fn(async () => [{ '?column?': 1 }]) };
    await expect(assertBankHead(bank, ' A1010 ')).resolves.toBeUndefined();
    expect(bank.query.mock.calls[0][1]).toEqual(['A1010']);
  });
  it('the hold services check the bank head before anything else is done', async () => {
    const ds: any = { query: jest.fn(async () => []) };
    const seq: any = { getNextVoucherNumber: jest.fn() };
    const svc = new LoanEarlyClosureHoldService(ds, seq, {} as any, { afterPaymentHooks: [] } as any);
    (svc as any).ensureTable = jest.fn(async () => undefined);
    await expect(svc.create({ mbno: '5', loancaseno: '77', paymentMode: 'BANK', bankCode: 'L1004' } as any, 'c')).rejects.toThrow(/not a bank account head/);
    expect(seq.getNextVoucherNumber).not.toHaveBeenCalled();
  });
});

describe('ES-1035 re-agreement copies sureties to suretymaster', () => {
  const svc = () => new LoanReagreementService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  const runner = (lp: any[], has: any[]) => {
    const calls: Array<{ sql: string; p?: any[] }> = [];
    return { calls, query: jest.fn(async (sql: string, p?: any[]) => { calls.push({ sql, p }); if (/FROM loan_pending/.test(sql)) return lp; if (/FROM suretymaster/.test(sql)) return has; return []; }) };
  };
  it('inserts a row for the new case when it carries sureties', async () => {
    const r = runner([{ g1mbno: 610031971, g2mbno: 610031984 }], []);
    await (svc() as any).syncSuretymaster(r, '5', '889296');
    const ins = r.calls.find((c) => /INSERT INTO suretymaster/.test(c.sql));
    expect(ins!.p).toEqual(['5', 610031971, 610031984, '889296']);
  });
  it('updates the row when it already exists', async () => {
    const r = runner([{ g1mbno: 8, g2mbno: 0 }], [{}]);
    await (svc() as any).syncSuretymaster(r, '5', '9');
    expect(r.calls.some((c) => /UPDATE suretymaster/.test(c.sql))).toBe(true);
    expect(r.calls.some((c) => /INSERT INTO suretymaster/.test(c.sql))).toBe(false);
  });
  it('writes nothing for a case without sureties, and removes a stale row', async () => {
    const none = runner([{ g1mbno: 0, g2mbno: null }], []);
    await (svc() as any).syncSuretymaster(none, '5', '9');
    expect(none.calls.some((c) => /INSERT|UPDATE|DELETE/.test(c.sql))).toBe(false);
    const stale = runner([{ g1mbno: 0, g2mbno: 0 }], [{}]);
    await (svc() as any).syncSuretymaster(stale, '5', '9');
    expect(stale.calls.some((c) => /DELETE FROM suretymaster/.test(c.sql))).toBe(true);
  });
});

describe('Pass Transactions (ES-824, ES-825, ES-1049)', () => {
  const build = (o: { header: any; details?: any[]; staged?: any[]; loanMaster?: any[]; balances?: Record<string, number> }) => {
    const calls: Array<{ sql: string; params?: any[] }> = [];
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string, params?: any[]) => {
        calls.push({ sql, params });
        if (sql.includes('FROM vouchers WHERE "voucherNumber"')) return [o.header];
        if (/SELECT mbno, code, trans_type, trans_amt(, acc_type)? FROM transactions WHERE receipt_vchr_no/.test(sql)) return o.staged ?? [];
        if (/FROM transactions WHERE receipt_vchr_no/.test(sql)) return o.details ?? [];
        if (sql.includes('MAX(ledgerid)')) return [{ max_id: '10' }];
        if (sql.includes('MAX(trans_no)')) return [{ max_no: '20' }];
        if (sql.includes('FROM loan_master WHERE loancaseno::text') || sql.includes('SELECT mbno, loantype, loan_amt FROM loan_master')) return o.loanMaster ?? [];
        if (sql.includes('FROM member_balances WHERE mbno')) {
          const k = String(params?.[0]);
          return o.balances && k in o.balances ? [{ bal: String(o.balances[k]) }] : [];
        }
        if (sql.includes('pflag FROM headmaster')) return [{ pflag: 'A' }];
        return [];
      }),
    };
    const ds: any = { createQueryRunner: jest.fn(() => qr), query: jest.fn(async () => []) };
    const service = new PassTransactionService(
      ds, { getConfigValue: jest.fn().mockResolvedValue(12) } as any,
      { checkEligibility: jest.fn(), getDisbursementDeductions: jest.fn().mockResolvedValue([]) } as any,
      { recordLoanAddition: jest.fn(), removeLoanAddition: jest.fn().mockResolvedValue(0) } as any,
      { calculateEarlyClosure: jest.fn(), applyReceiptToLoans: jest.fn().mockResolvedValue([]) } as any, // ES-551: a receipt applies the money to the loans
      { passInTransaction: jest.fn(), reverseInTransaction: jest.fn() } as any,
      { place: jest.fn(), release: jest.fn(), reinstateConsolidated: jest.fn().mockResolvedValue(undefined) } as any,
    );
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    return { service, calls };
  };
  const receipt = (over: any = {}) => ({
    voucherNumber: 'R1', voucherType: 'RECEIPT', status: 'PENDING', description: 'x', memberId: 1001, remarks: '', bankName: null, chequeNumber: null,
    voucherDate: new Date(2026, 11, 11), ...over,
  });
  const crLine = { trans_no: 1, trans_type: 'CR', trans_amt: '100', code: 'A1002', mbno: 1001, acc_type: 'RLN', narration: 'x' };
  afterEach(() => { jest.restoreAllMocks(); (postingDate.assertPostingDateOpen as jest.Mock).mockReset(); });

  it('ES-825: a repayment receipt for a member with no loan is refused and the balance is not touched', async () => {
    const { service, calls } = build({ header: receipt(), details: [crLine], balances: { '1001': 0 } });
    await expect(service.passTransaction('R1', 'mgr')).rejects.toThrow(/owes only/);
    expect(calls.some((c) => c.sql.includes('UPDATE member_balances'))).toBe(false);
  });
  it('ES-825: a repayment within the balance is still posted', async () => {
    const { service, calls } = build({ header: receipt(), details: [crLine], balances: { '1001': 250 } });
    await service.passTransaction('R1', 'mgr');
    expect(calls.find((c) => c.sql.includes('UPDATE member_balances SET regularloan'))?.params).toEqual([150, 1001]);
  });

  const disbursement = (bal: number) => build({
    header: receipt({ voucherNumber: 'P1', voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' }),
    loanMaster: [{ mbno: 1001, loantype: 'RLN', loan_amt: '5000' }], balances: { '1001': bal },
  });
  it('ES-824: Reverse takes back exactly the disbursed amount', async () => {
    const { service, calls } = disbursement(7000);
    await service.reverseTransaction('P1');
    expect(calls.find((c) => c.sql.includes('UPDATE member_balances SET regularloan'))?.params).toEqual([5000, 1001]);
    expect(calls.some((c) => c.sql.includes('GREATEST'))).toBe(false);
  });
  it('ES-824: Reverse refuses, instead of hiding it at 0, when the balance is lower than the disbursement', async () => {
    const { service, calls } = disbursement(1200);
    await expect(service.reverseTransaction('P1')).rejects.toThrow(/out of step/);
    expect(calls.some((c) => c.sql.includes('UPDATE member_balances'))).toBe(false);
  });

  it('ES-1049: the closed-day message names the voucher\'s own date, not the day before', async () => {
    (postingDate.assertPostingDateOpen as jest.Mock).mockImplementation(async (_r: any, d: Date) => {
      if (d.getDate() === 11) throw new Error('closed');
    });
    const { service } = build({ header: receipt(), details: [crLine], balances: { '1001': 500 } });
    await expect(service.passTransaction('R1', 'mgr')).rejects.toThrow('dated 2026-12-11 and that day is closed');
  });
});

describe('ES-1050 the approver code is only used up by an action that happened', () => {
  const claim: any = {
    performer: { id: 1, username: 'mgr' }, approver: { id: 9, username: 'appr1' }, actions: ['reverse_transactions'],
    target: 'VCH3927', step: 5000, previousStep: 4999,
  };
  const ctx = (c: any) => ({ switchToHttp: () => ({ getRequest: () => ({ authCodeClaim: c }) }) }) as any;
  const twofa = () => ({ confirmClaim: jest.fn(async () => undefined), releaseClaim: jest.fn(async () => undefined) });

  it('a successful action is confirmed (audit written) and not released', async () => {
    const t = twofa();
    const out = await lastValueFrom(new AuthCodeOutcomeInterceptor(t as any).intercept(ctx(claim), { handle: () => of({ ok: 1 }) }));
    expect(out).toEqual({ ok: 1 });
    expect(t.confirmClaim).toHaveBeenCalledWith(claim);
    expect(t.releaseClaim).not.toHaveBeenCalled();
  });
  it('a refused action hands the code back, writes no approval and rethrows the same error', async () => {
    const t = twofa();
    const boom = new BadRequestException('reason too short');
    await expect(lastValueFrom(new AuthCodeOutcomeInterceptor(t as any).intercept(ctx(claim), { handle: () => throwError(() => boom) }))).rejects.toBe(boom);
    expect(t.releaseClaim).toHaveBeenCalledWith(claim, 'reason too short');
    expect(t.confirmClaim).not.toHaveBeenCalled();
  });
  it('a request with no claim passes straight through', async () => {
    const t = twofa();
    const out = await lastValueFrom(new AuthCodeOutcomeInterceptor(t as any).intercept(ctx(undefined), { handle: () => of(7) }));
    expect(out).toBe(7);
    expect(t.confirmClaim).not.toHaveBeenCalled();
  });

  // TwoFaService itself: confirm writes "action_approved", release restores the step and audits "action_not_performed"
  const service = () => {
    const svc: any = Object.create(TwoFaService.prototype);
    svc.audit = jest.fn(async () => undefined);
    svc.q = jest.fn(async () => []);
    return svc;
  };
  it('confirmClaim writes one action_approved row per action', async () => {
    const svc = service();
    await svc.confirmClaim({ ...claim, actions: ['a', 'b'] });
    expect(svc.audit).toHaveBeenCalledTimes(2);
    expect(svc.audit.mock.calls[0]).toEqual([1, 'mgr', 'action_approved', 'a VCH3927 approved by appr1']);
  });
  it('releaseClaim puts the approver step back only if it is still the claimed one, and audits that nothing was done', async () => {
    const svc = service();
    await svc.releaseClaim(claim, 'reason too short');
    const upd = svc.q.mock.calls[0];
    expect(upd[0]).toMatch(/SET loan_totp_last_step = \$3 WHERE userid = \$1 AND loan_totp_last_step = \$2/);
    expect(upd[1]).toEqual([9, 5000, 4999]);
    expect(svc.audit.mock.calls[0][2]).toBe('action_not_performed');
    expect(svc.audit.mock.calls.some((c: any[]) => c[2] === 'action_approved')).toBe(false);
  });
  it('a used recovery code is given back too', async () => {
    const svc = service();
    await svc.releaseClaim({ ...claim, step: undefined, recoveryId: 33 }, 'x');
    expect(svc.q.mock.calls[0][0]).toContain('UPDATE loan_recovery_codes SET used_at = NULL');
    expect(svc.q.mock.calls[0][1]).toEqual([33]);
  });
});
