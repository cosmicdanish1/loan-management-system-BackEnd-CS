import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { lockLedgerIds, lockNextId } from 'src/modules/shared/utils/ledger-lock';
import { assertYearHasEnded } from 'src/modules/shared/utils/year-ended';
import { MenuRightGuard, RequireMenuAction } from 'src/modules/auth/guards/menu-right.guard';
import { DemandImportService } from 'src/modules/transaction/services-v2/demand-import.service';
import { CompulsoryDepositService } from 'src/modules/transaction/services-v2/compulsory-deposit.service';
import { RdFinancialYearClosingService } from 'src/modules/rd/services/rd-financial-year-closing.service';
import { ensureRdVoucherEffects, resetRdVoucherEffectsCache } from 'src/modules/rd/rd-voucher-effects';

const keysOf = async (calls: Array<(r: any) => Promise<void>>) => {
  const seen: string[] = [];
  const runner = { query: async (_s: string, p?: any[]) => { if (!seen.includes(p![0])) seen.push(p![0]); return []; } };
  for (const c of calls) await c(runner);
  return seen;
};

describe('one lock order for every posting', () => {
  const v = (r: any) => lockNextId(r, 'vouchers', 'id');
  const t = (r: any) => lockNextId(r, 'transactions', 'trans_no');
  const l = (r: any) => lockNextId(r, 'ledger', 'ledgerid');
  const shared = ['vouchers.id', 'transactions.trans_no', 'ledger.ids'];

  it.each([[[v, t, l]], [[l, v, t]], [[v, l, t]], [[lockLedgerIds, v, t]], [[t, l, v]]])('takes the shared locks in the same order (%#)', async (calls) => {
    expect((await keysOf(calls)).filter((k) => shared.includes(k))).toEqual(shared);
  });

  it('leaves other tables alone', async () => {
    expect(await keysOf([(r) => lockNextId(r, 'loan_master', 'loancaseno')])).toEqual(['loan_master.loancaseno']);
  });
});

describe('ES-957: a right on the whole controller', () => {
  @RequireMenuAction('JOTTING')
  class Whole { plain() { /* no own right */ } @RequireMenuAction('OTHER') own() { /* own right */ } }
  const guard = (allowed: string[] | null) => new MenuRightGuard(new Reflector(), { query: async () => [{ userlevelid: 3 }] } as any, { getAllowedActions: async () => allowed } as any);
  const ctx = (h: 'plain' | 'own') => ({ getHandler: () => Whole.prototype[h], getClass: () => Whole, switchToHttp: () => ({ getRequest: () => ({ user: { id: 1 } }) }) }) as any;

  it('refuses a user without it', async () => { await expect(guard(['CALCULATOR']).canActivate(ctx('plain'))).rejects.toMatchObject({ status: 403 }); });
  it('lets a user with it, and an administrator, in', async () => {
    await expect(guard(['JOTTING']).canActivate(ctx('plain'))).resolves.toBe(true);
    await expect(guard(null).canActivate(ctx('plain'))).resolves.toBe(true);
  });
  it('the right of the route itself wins', async () => {
    await expect(guard(['OTHER']).canActivate(ctx('own'))).resolves.toBe(true);
    await expect(guard(['JOTTING']).canActivate(ctx('own'))).rejects.toMatchObject({ status: 403 });
  });
});

describe('ES-1043: E/LOAN of a member whose only loan is a Loan Against RD', () => {
  const problems = (aln: number, held: Array<[string, number]>) =>
    (DemandImportService.prototype as any).loanRowProblems({ memberId: '7', alnAmount: aln, rlnAmount: 0, interest: 0, totalDemand: aln }, new Map(held));
  it('is accepted up to the balance of that loan', () => { expect(problems(1333, [['7|ELN', 3333]])).toEqual([]); });
  it('is refused above it', () => { expect(problems(4000, [['7|ELN', 3333]])[0]).toContain("Loan Against RD balance ₹3333.00"); });
  it('an emergency loan stays the limit when there is one (the posting pays that one only)', () => {
    expect(problems(1333, [['7|ALN', 1000], ['7|ELN', 3333]])[0]).toContain('emergency loan balance ₹1000.00');
  });
  it('no loan at all is still refused', () => { expect(problems(10, [])[0]).toContain('emergency loan balance ₹0.00'); });
});

describe('ES-1105: bulk RD/CD charge on locked money', () => {
  const run = async (charge: number, lien: number) => {
    const writes: string[] = [];
    const qr = {
      connect: async () => undefined, startTransaction: async () => undefined, commitTransaction: async () => undefined, rollbackTransaction: async () => undefined, release: async () => undefined,
      query: async (sql: string) => {
        if (/^\s*(INSERT|UPDATE)/i.test(sql)) writes.push(sql);
        if (/FROM headmaster/.test(sql)) return [{ ok: 1 }];
        if (/FROM member_master/.test(sql)) return [{ mbno: '7', isactive: 'Y' }];
        if (/FROM rd_lien/.test(sql)) return lien ? [{ mbno: '7', locked: lien }] : [];
        if (/FROM system_configs/.test(sql)) return [{ value: '100' }];
        if (/FROM member_balances/.test(sql)) return [{ mbno: '7', bal: 1090 }];
        return [{ next_id: 1 }];
      },
    };
    const svc = new (CompulsoryDepositService as any)({ createQueryRunner: () => qr }, { getNextVoucherNumber: async () => { throw new Error('PAST THE CHECKS'); } });
    const e: any = await svc.postCDInterestAction({ incomeHeadCode: 'I1003', totalAmount: charge, distributions: [{ memberNo: 7, postAmount: charge }] }, 'x', 'charge').catch((x: any) => x);
    return { message: String(e.message), writes };
  };
  it('refuses a charge that eats into the lock', async () => {
    const r = await run(1000, 900);
    expect(r.message).toContain('locked as security for a Loan Against RD');
    expect(r.writes).toEqual([]);
  });
  it('allows what is free (1090 - 900 - 100 = 90) and a member without a lock', async () => {
    expect((await run(90, 900)).message).not.toContain('locked as security');
    expect((await run(1000, 0)).message).not.toContain('locked as security');
  });
});

describe('RD/CD year closing only after the year has ended', () => {
  const db = (working: string, rule?: string) => ({ query: jest.fn(async (sql: string) => {
    if (/RULE_YEAR_END_ALLOW_EARLY/.test(sql)) return rule ? [{ value: rule }] : [];
    if (/getworkingdate/.test(sql)) return [{ d: working }];
    if (/AS d FROM yearend/.test(sql)) return [{ d: '2027-03-31' }];
    if (/end_date FROM yearend/.test(sql)) return [{ end_date: '2027-03-31' }];
    if (/FROM yearend/.test(sql)) return [{ ok: 1 }];
    return [];
  }) });
  it('is refused in August, allowed on 31 March and with the test rule', async () => {
    await expect(assertYearHasEnded(db('2026-08-26'), 2)).rejects.toMatchObject({ response: { code: 'YEAR_NOT_ENDED' } });
    await expect(assertYearHasEnded(db('2027-03-31'), 2)).resolves.toBeUndefined();
    await expect(assertYearHasEnded(db('2026-08-26', 'true'), 2)).resolves.toBeUndefined();
  });
  it('stops both the single closing and close-all before any member is worked out', async () => {
    const svc: any = Object.create(RdFinancialYearClosingService.prototype);
    svc.dataSource = db('2026-08-26');
    svc.listMembersWithActivity = jest.fn();
    svc.interestCalculation = { evaluatePattern: jest.fn() };
    await expect(svc.closeFinancialYear(2, 'x')).rejects.toMatchObject({ response: { code: 'YEAR_NOT_ENDED' } });
    await expect(svc.closeMemberYear('7', 2, 'x')).rejects.toMatchObject({ response: { code: 'YEAR_NOT_ENDED' } });
    expect(svc.listMembersWithActivity).not.toHaveBeenCalled();
    expect(svc.interestCalculation.evaluatePattern).not.toHaveBeenCalled();
  });
});

describe('rd_voucher_effects: no table change inside a live posting', () => {
  const run = async (n: number) => {
    resetRdVoucherEffectsCache();
    const sql: string[] = [];
    await ensureRdVoucherEffects({ query: async (s: string) => { sql.push(s); return /information_schema/.test(s) ? [{ n }] : []; } });
    resetRdVoucherEffectsCache();
    return sql.filter((s) => /ALTER TABLE|CREATE/.test(s)).length;
  };
  it('changes nothing when the table is complete, and completes an older one', async () => {
    expect(await run(2)).toBe(0);
    expect(await run(1)).toBeGreaterThan(0);
  });
});
