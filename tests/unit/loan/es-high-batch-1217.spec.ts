// ES-959, ES-956, ES-957, ES-996, ES-1054 (ES-1011 / ES-1043 are in tests/unit/transaction/ledger-posting.service.spec.ts)
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../../../src/modules/auth/menu-action-map';
import { DesignationController } from '../../../src/modules/admin/controllers/designation.controller';
import { NotificationController } from '../../../src/modules/notification/controllers/notification.controller';
import { ReportV2Controller } from '../../../src/modules/report/report-v2.controller';
import { CashBookController } from '../../../src/modules/cashbook/cashbook.controller';
import { DayBookController } from '../../../src/modules/daybook/daybook.controller';
import { UtilitiesController } from '../../../src/modules/utilities/utilities.controller';
import { UtilityController } from '../../../src/modules/utility/utility.controller';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';
import { MemberV2Controller } from '../../../src/modules/member/member-v2.controller';
import { LoanEarlyClosureHoldService } from '../../../src/modules/loan/services-v2/early-closure/loan-early-closure-hold.service';
import * as postingDate from '../../../src/modules/shared/utils/posting-date';

jest.mock('../../../src/modules/shared/utils/posting-date', () => ({
  ...jest.requireActual('../../../src/modules/shared/utils/posting-date'),
  assertPostingDateOpen: jest.fn(),
  resolvePostingDate: jest.fn(),
}));

const menu = (c: any, m: string) => Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, c.prototype[m]) as string[] | undefined;
const routeHandlers = (c: any) => Object.getOwnPropertyNames(c.prototype).filter((n) => n !== 'constructor' && typeof c.prototype[n] === 'function' && Reflect.getMetadata('path', c.prototype[n]) !== undefined);

describe('ES-959 Designation edit', () => {
  const mk = () => { const svc: any = { update: jest.fn(async (c: string, d: any) => ({ code: c, ...d })) }; return { ctl: new DesignationController(svc), svc }; };
  it('the same code in the body is ignored and not passed on', async () => {
    const { ctl, svc } = mk();
    await ctl.update('D1', { code: 'D1', name: 'Clerk', level: 3 } as any);
    expect(svc.update).toHaveBeenCalledWith('D1', { name: 'Clerk', level: 3 });
  });
  it('no code in the body works as before', async () => {
    const { ctl, svc } = mk();
    await ctl.update('D1', { name: 'Clerk' } as any);
    expect(svc.update).toHaveBeenCalledWith('D1', { name: 'Clerk' });
  });
  it('a different code in the body is refused and nothing is saved', async () => {
    const { ctl, svc } = mk();
    expect(() => ctl.update('D1', { code: 'D2', name: 'X' } as any)).toThrow(BadRequestException);
    expect(svc.update).not.toHaveBeenCalled();
  });
});

describe('ES-956 every notification route needs the Communication Hub / Notification Centre right', () => {
  const names = routeHandlers(NotificationController);
  it('has handlers', () => expect(names.length).toBeGreaterThanOrEqual(11));
  it.each(names)('%s', (n) => expect(menu(NotificationController, n)).toEqual(['COMMUNICATION_HUB', 'NOTIFICATION_CENTRE']));
});

describe('ES-957 reports, lists and loan reads need a window right', () => {
  it('the named reports need their own window', () => {
    expect(menu(ReportV2Controller, 'getMemberLoanDetail')).toEqual(['MEMBER_LOAN_DETAIL']);
    expect(menu(ReportV2Controller, 'getSuretyRegister')).toEqual(['SURETY_REGISTER']);
    expect(menu(ReportV2Controller, 'getVotersList')).toEqual(['VOTERS_WITHDRAWL_LIST']);
  });
  it('a Calculator-only user holds none of the rights the lists accept', () => {
    expect(ANY_WINDOW_RIGHT).not.toContain('CALCULATOR');
    expect(ANY_WINDOW_RIGHT).not.toContain('SOCIETY_CALCULATOR');
  });
  it('no report route is left open', () => {
    const open = routeHandlers(ReportV2Controller).filter((n) => !menu(ReportV2Controller, n));
    expect(open).toEqual([]);
  });
  it('cashbook and daybook lists are protected', () => {
    for (const n of routeHandlers(CashBookController)) expect(menu(CashBookController, n)).toBeDefined();
    for (const n of routeHandlers(DayBookController)) expect(menu(DayBookController, n)).toBeDefined();
  });
  it('utilities lookups named in the ticket are protected', () => {
    const u: any = UtilitiesController.prototype;
    const named = Object.getOwnPropertyNames(u).filter((n) => ['searchDeposits', 'searchSbAccounts', 'getBusinessRules', 'getHeadMaster'].includes(n));
    for (const n of named) expect(menu(UtilitiesController, n)).toBeDefined();
    expect(Object.getOwnPropertyNames(UtilityController.prototype).filter((n) => /^search/i.test(n)).every((n) => !!menu(UtilityController, n))).toBe(true);
  });
  it('loan reads are protected, but the calculator routes stay open', () => {
    const open = routeHandlers(LoanV2Controller).filter((n) => !menu(LoanV2Controller, n));
    expect(open.sort()).toEqual(open.filter((n) => /calculate|amortization|rateDefaults|RateDefaults/i.test(n)).sort());
  });
});

describe('ES-996 Member Master write routes need the Member Master right', () => {
  it.each(['saveMember', 'remove', 'update', 'create'])('%s', (n) => {
    if (typeof (MemberV2Controller.prototype as any)[n] !== 'function') return;
    expect(menu(MemberV2Controller, n)).toEqual(expect.arrayContaining(['MEMBER_MASTER']));
  });
  it('every route of the controller has a right', () => {
    expect(routeHandlers(MemberV2Controller).filter((n) => !menu(MemberV2Controller, n))).toEqual([]);
  });
});

describe('ES-1054 an early closure waiting for the next EMI is posted on the open working date', () => {
  const plan = { rows: [], expectedLoanBalance: 36666.67, finalClosureAmount: 36666.67, adjustPayrollLag: false };
  const mk = () => {
    const calls: Array<{ sql: string; p?: any[] }> = [];
    const qr: any = {
      query: jest.fn(async (sql: string, p?: any[]) => {
        calls.push({ sql, p });
        if (/FROM loan_early_closure_holds/.test(sql)) return [{ status: 'PENDING', next_month: true, plan, loancaseno: '889409', mbno: '990041723', loantype: 'ELN' }];
        if (/FROM loan_master/.test(sql)) return [{ mbno: '990041723', loantype: 'ELN', balance: '36666.67', consolidated_into_loancaseno: null }];
        return [];
      }),
    };
    const svc: any = new LoanEarlyClosureHoldService({ query: jest.fn(async () => []) } as any, {} as any, {} as any, { afterPaymentHooks: [] } as any);
    svc.ensureTable = jest.fn(async () => undefined);
    return { svc, qr, calls };
  };
  beforeEach(() => {
    (postingDate.resolvePostingDate as jest.Mock).mockResolvedValue({ date: '2027-09-11' });
    (postingDate.assertPostingDateOpen as jest.Mock).mockImplementation(async (_r: any, d: any) => {
      if (String(d instanceof Date ? d.toDateString() : d).includes('Sep 10 2027')) throw new BadRequestException('closed');
    });
  });

  it('the voucher raised on a closed day is re-dated to the working date and passes the open-day check', async () => {
    const { svc, qr, calls } = mk();
    const header: any = { voucherDate: new Date('2027-09-10T00:00:00') };
    await svc.passInTransaction(qr, 'VCH3947', header, [], 'clerk').catch(() => undefined);
    const redate = calls.find((c) => /UPDATE vouchers SET "voucherDate"/.test(c.sql));
    expect(redate).toBeDefined();
    expect(redate!.p![1]).toBe('VCH3947');
    expect(new Date(redate!.p![0]).toDateString()).toBe(new Date('2027-09-11T00:00:00').toDateString());
    expect(new Date(header.voucherDate).toDateString()).toBe(new Date('2027-09-11T00:00:00').toDateString());
  });

  it('a closure that is not waiting for next month keeps its own date (and is still refused when that day is closed)', async () => {
    const { svc, qr, calls } = mk();
    qr.query.mockImplementation(async (sql: string, p?: any[]) => {
      calls.push({ sql, p });
      if (/FROM loan_early_closure_holds/.test(sql)) return [{ status: 'PENDING', next_month: false, plan, loancaseno: '1', mbno: '5', loantype: 'ELN' }];
      if (/FROM loan_master/.test(sql)) return [{ mbno: '5', loantype: 'ELN', balance: '36666.67', consolidated_into_loancaseno: null }];
      return [];
    });
    await expect(svc.passInTransaction(qr, 'V1', { voucherDate: new Date('2027-09-10T00:00:00') }, [], 'c')).rejects.toThrow(/is closed/);
    expect(calls.some((c) => /UPDATE vouchers SET "voucherDate"/.test(c.sql))).toBe(false);
  });

  it('when the automatic pass fails the reason is kept on the hold so Past Transaction can show it', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => (/FROM loan_early_closure_holds/.test(sql) && /SELECT/.test(sql) ? [{ voucher_no: 'VCH3947', next_month: true }] : [])) };
    const svc: any = new LoanEarlyClosureHoldService(ds, {} as any, {} as any, { afterPaymentHooks: [] } as any);
    svc.ensureTable = jest.fn(async () => undefined);
    svc.getPendingForLoan = jest.fn(async () => ({ voucher_no: 'VCH3947', next_month: true }));
    svc.isAutoPassOn = jest.fn(async () => true);
    (LoanEarlyClosureHoldService as any).passTransactionProvider = () => async () => { throw new Error('some refusal'); };
    const r = await svc.onLoanPayment('990041723', '889409');
    expect(r.passed).toBe(false);
    const save = ds.query.mock.calls.find((c: any[]) => /SET last_auto_pass_error/.test(c[0]));
    expect(save[1]).toEqual(['VCH3947', 'some refusal']);
    (LoanEarlyClosureHoldService as any).passTransactionProvider = undefined;
  });

  it('ES-1034: with auto-pass off the hold gets a visible note that the awaited EMI is in', async () => {
    const ds: any = { query: jest.fn(async () => []) };
    const svc: any = new LoanEarlyClosureHoldService(ds, {} as any, {} as any, { afterPaymentHooks: [] } as any);
    svc.ensureTable = jest.fn(async () => undefined);
    svc.getPendingForLoan = jest.fn(async () => ({ voucher_no: 'VCH77', next_month: true }));
    svc.isAutoPassOn = jest.fn(async () => false);
    const r = await svc.onLoanPayment('5', '9');
    expect(r.passed).toBe(false);
    const save = ds.query.mock.calls.find((c: any[]) => /SET last_auto_pass_error/.test(c[0]));
    expect(save[1][0]).toBe('VCH77');
    expect(save[1][1]).toMatch(/Auto-pass is off/);
  });

  it('ES-1034: the hold registers itself with the shared observer list used by Demand Posting', () => {
    const { loanPaymentObservers } = require('../../../src/modules/shared/utils/loan-payment-hooks');
    const before = loanPaymentObservers.length;
    new LoanEarlyClosureHoldService({ query: jest.fn() } as any, {} as any, {} as any, { afterPaymentHooks: [] } as any);
    expect(loanPaymentObservers.length).toBe(before + 1);
  });
});
