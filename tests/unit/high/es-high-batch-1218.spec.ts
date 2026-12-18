import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { assertRdDebitsKeepLien, freeRdAmount } from '../../../src/modules/shared/utils/rd-lien-guard';
import { applyMemberBalanceLine } from '../../../src/modules/transaction/services-v2/member-balance-line';
import { ensureRdVoucherEffects, reapplyRdVoucherEffects, resetRdVoucherEffectsCache, undoRdVoucherEffects } from '../../../src/modules/rd/rd-voucher-effects';
import { BoundedIntQueryPipe } from '../../../src/common/pipes/query-parse.pipes';
import { MemberStatusController } from '../../../src/modules/member-status/member-status.controller';
import { RdFinancialYearClosingController } from '../../../src/modules/rd/controllers/rd-financial-year-closing.controller';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { CashBookService } from '../../../src/modules/cashbook/cashbook.service';
import { DepositReportsService } from '../../../src/modules/report/services-v2/deposit-reports.service';

describe('ES-1105: RD/CD that secures a Loan Against RD cannot be moved by a transfer', () => {
  const runner = (o: { lien?: number; bal?: number; min?: string }) => ({
    query: jest.fn(async (sql: string) => {
      if (/FROM rd_lien/.test(sql)) return o.lien ? [{ mbno: '5', locked: o.lien }] : [];
      if (/FROM system_configs/.test(sql)) return o.min !== undefined ? [{ value: o.min }] : [];
      if (/FROM member_balances/.test(sql)) return [{ bal: o.bal ?? 0 }];
      return [];
    }),
  });
  it('free amount = balance - lien - minimum (all of it when there is no lien)', () => {
    expect(freeRdAmount(1090, 900, 1000)).toBe(0);
    expect(freeRdAmount(5000, 900, 1000)).toBe(3100);
    expect(freeRdAmount(1090, 0, 1000)).toBe(1090);
  });
  it('refuses a debit that takes RD/CD below the lien + minimum balance (the ticket case: 1000 of 1090 with 900 locked)', async () => {
    await expect(assertRdDebitsKeepLien(runner({ lien: 900, bal: 1090 }), new Map([['5', 1000]]))).rejects.toThrow(/locked as security for a Loan Against RD/);
  });
  it('allows a debit that leaves the lien and the minimum covered', async () => {
    await expect(assertRdDebitsKeepLien(runner({ lien: 900, bal: 5000 }), new Map([['5', 3000]]))).resolves.toBeUndefined();
  });
  it('a member with no lien is not touched', async () => {
    await expect(assertRdDebitsKeepLien(runner({ bal: 1090 }), new Map([['5', 1090]]))).resolves.toBeUndefined();
  });
});

describe('ES-1106: MD (L1002) and MD1 (L1045) do not cover each other', () => {
  const FRS = { col: 'frsbalance', type: 'LIABILITY' as const };
  const mk = (headNetAfter: number, bal = 600) => ({
    query: jest.fn(async (sql: string) => {
      if (/FROM member_balances WHERE mbno/.test(sql)) return [{ bal, rln: 0 }];
      if (/FROM ledger WHERE TRIM\(code\)/.test(sql)) return [{ net: headNetAfter }];
      return [];
    }),
  });
  it('refuses an MD payout above what the MD head holds even though the shared column could cover it', async () => {
    // member holds MD 100 and MD1 1000; a 500 payout on L1002 leaves the L1002 head at -400 (ledger row already written)
    await expect(applyMemberBalanceLine(mk(-400, 1100), { mbno: '9', voucherNo: 'P1', headCode: 'L1002', balCol: FRS, side: 'DR', amount: 500, enforceCover: true }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
  it('allows a payout the head itself covers', async () => {
    const r = mk(0, 1100);
    await expect(applyMemberBalanceLine(r, { mbno: '9', voucherNo: 'P1', headCode: 'L1002', balCol: FRS, side: 'DR', amount: 100, enforceCover: true })).resolves.toBeTruthy();
  });
});

describe('ES-1109: a reversed RD voucher that is passed again gets its effects back', () => {
  beforeEach(() => resetRdVoucherEffectsCache());
  it('reverse marks the effect undone; a re-pass adds the paid amount back and clears the mark', async () => {
    const effect: any = { id: 1, kind: 'PAID', installment_id: 7, event_id: null, amount: '50', undone_at: null };
    const inst = { paid: 50 };
    const q = jest.fn(async (sql: string, p?: any[]) => {
      if (/SELECT kind, installment_id.*undone_at IS NULL/.test(sql)) return effect.undone_at ? [] : [effect];
      if (/SELECT paid_amount, withdrawn_amount/.test(sql)) return [{ paid_amount: inst.paid, withdrawn_amount: 0 }];
      if (/UPDATE rd_installment_ledger SET paid_amount = \$1/.test(sql)) { inst.paid = p![0]; return []; }
      if (/UPDATE rd_voucher_effects SET undone_at = now\(\)/.test(sql)) { effect.undone_at = 'now'; return []; }
      if (/SELECT id, kind, installment_id.*undone_at IS NOT NULL/.test(sql)) return effect.undone_at ? [effect] : [];
      if (/UPDATE rd_installment_ledger SET paid_amount = paid_amount \+ \$1/.test(sql)) { inst.paid += p![0]; return [{ id: 7 }]; }
      if (/SET undone_at = NULL/.test(sql)) { effect.undone_at = null; return []; }
      return [];
    });
    await ensureRdVoucherEffects({ query: q });
    await undoRdVoucherEffects({ query: q }, 'VCH1109', 'RD_CD_COUNTER', 50);
    expect(inst.paid).toBe(0);
    expect(effect.undone_at).toBe('now');
    const r = await reapplyRdVoucherEffects({ query: q }, 'VCH1109', 'RD_CD_COUNTER');
    expect(r.reapplied).toBe(1);
    expect(inst.paid).toBe(50); // the month is PAID again, as the ledger and the member balance say
    expect(effect.undone_at).toBeNull();
  });
  it('a first pass (nothing undone) and other vouchers do nothing', async () => {
    const q = jest.fn(async () => []);
    expect(await reapplyRdVoucherEffects({ query: q }, 'V1', 'RD_CD_COUNTER')).toEqual({ reapplied: 0 });
    expect(await reapplyRdVoucherEffects({ query: q }, 'V1', 'SOMETHING_ELSE')).toEqual({ reapplied: 0 });
  });
});

describe('ES-1107 / ES-1110 / ES-1102: controllers', () => {
  it('ES-1107: an override with no reason reaches the service as empty (the service refuses it), no invented text', async () => {
    const service: any = { closeMemberYear: jest.fn(async () => ({})) };
    const ctrl = new RdFinancialYearClosingController(service);
    await ctrl.closeOne('990042509' as any, 1, { overrideEligible: true } as any, { user: { username: 'u' } });
    expect(service.closeMemberYear.mock.calls[0][3].reason).toBe('');
  });
  it('ES-1110: the four Member Status reads need the MEMBER_STATUS window right', () => {
    for (const m of ['summary', 'list', 'check', 'history']) {
      expect(Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, (MemberStatusController.prototype as any)[m])).toEqual(['MEMBER_STATUS']);
    }
  });
  it('ES-1102: a missing offset uses the default 0', () => {
    expect(new BoundedIntQueryPipe('offset', 0, 0, 10000000).transform(undefined)).toBe(0);
  });
});

describe('ES-1116: Cash Book opening and closing', () => {
  it('opening is the cash before the day (shared SQL, date as text); closing = opening + the A1001 DR - CR of the day', async () => {
    const entries = { select: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        { code: 'A1001', trans_type: 'DR', trans_amt: '254591.56' }, { code: 'A1001', trans_type: 'CR', trans_amt: '92803' },
        { code: 'L1004', trans_type: 'CR', trans_amt: '161788.56' }, { code: 'L1001', trans_type: 'DR', trans_amt: '0.00' }]) };
    const ledger: any = { createQueryBuilder: jest.fn(() => entries), query: jest.fn(async () => [{ balance: '2990406831.28' }]) };
    const svc = new CashBookService(ledger, {} as any, {} as any, {} as any, { find: jest.fn(async () => []) } as any, { sortByHeadOrder: async (x: any) => x } as any);
    const r = await svc.getCashBookReport({ date: '2026-12-17' } as any);
    expect(ledger.query.mock.calls[0][1]).toEqual(['2026-12-17']);
    expect(r.openingBalance).toBeCloseTo(2990406831.28, 2);
    expect(r.netBalance).toBeCloseTo(161788.56, 2);
    expect(r.closingBalance).toBeCloseTo(2990568619.84, 2);
  });
  it('a day that does not exist is refused', async () => {
    const svc = new CashBookService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await expect(svc.getCashBookReport({ date: '2026-02-30' } as any)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-1128: passbook counts R as a credit and P as a debit', () => {
  it('every passbook column uses (CR,R) / (DR,P)', async () => {
    const sqls: string[] = [];
    const ds: any = { query: jest.fn(async (sql: string) => { sqls.push(sql); return []; }), getRepository: () => ({ findOne: async () => null, find: async () => [] }) };
    const svc: any = new DepositReportsService(ds);
    try { await svc.getPassBookPrinting({ memberNo: '990042531', accountType: 'RD' }); } catch { /* the mock has no member: only the SQL text matters */ }
    const text = sqls.join('\n');
    expect(text).not.toMatch(/trans_type\s*=\s*'CR'/);
    expect(text).not.toMatch(/trans_type\s*=\s*'DR'/);
  });
});
