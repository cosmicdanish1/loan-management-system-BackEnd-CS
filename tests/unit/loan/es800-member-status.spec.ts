import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  activateBorrowerIfInactive, assertCaseMembersUsable, canOverrideRetired, getMemberStatus,
  resetRetireOverrideColumnsFlag, suretyProblem,
} from '../../../src/modules/loan/loan-member-status';
import { LoanApplicationService } from '../../../src/modules/loan/services-v2/loan-application.service';
import { LoanSuretyService } from '../../../src/modules/loan/services-v2/loan-surety.service';

/** Fake database: members by number, users by id, one saved loan_pending row. */
function mkDb(o: { members?: Record<string, any>; users?: Record<string, any>; pending?: any; saved?: any[] } = {}) {
  const members = o.members ?? {};
  const calls: Array<[string, any[]]> = [];
  const route = (sql: string, p: any[] = []) => {
    calls.push([sql, p]);
    if (/FROM member_master/.test(sql)) {
      const m = members[String(p[0])];
      return m ? [{ isactive: 'Y', flg_retire: 'N', name: 'Name', ...m }] : [];
    }
    if (/FROM usermaster/.test(sql)) { const u = (o.users ?? {})[String(p[0])]; return u ? [u] : []; }
    if (/SELECT mbno, g1mbno, g2mbno, retire_override_reason FROM loan_pending/.test(sql)) return o.pending ? [o.pending] : [];
    if (/SELECT retire_override_reason AS r/.test(sql)) return o.saved ?? [];
    if (/to_regclass/.test(sql)) return [{ t: null }];
    if (/FROM getworkingdate/.test(sql)) return [];
    if (/open_case/.test(sql)) return [];
    if (/SELECT loancaseno.*FROM loan_pending/.test(sql)) return [];
    if (/FROM busrules/.test(sql)) return [{ max_amt: 1000000, max_inst: 120 }];
    if (/FROM member_balances/.test(sql)) return [{ total: 0 }];
    if (/FROM suretymaster/.test(sql)) return [];
    if (/INSERT INTO loan_pending|UPDATE loan_pending SET loantype/.test(sql)) return [{ loancaseno: p[p.length - 1] }];
    return [];
  };
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: jest.fn(async (s: string, p?: any[]) => route(s, p)) };
  const ds: any = { query: jest.fn(async (s: string, p?: any[]) => route(s, p)), createQueryRunner: jest.fn(() => qr) };
  return { ds, qr, calls };
}
const mkApp = (db: ReturnType<typeof mkDb>) => new LoanApplicationService(
  db.ds, { generateNextLoanCaseNo: jest.fn().mockResolvedValue('1001') } as any,
  { getConfigValue: jest.fn().mockRejectedValue(new Error('x')) } as any, { enforceEligibility: jest.fn().mockResolvedValue(undefined), getMaxExposureLimit: jest.fn().mockResolvedValue(1000000) } as any);
const body = (x: any = {}) => ({ memberNo: '5', loanType: 'Regular', loanAmount: 100000, noOfInstallments: 60, ...x });
const codeOf = (e: any) => e?.getResponse?.()?.code;

beforeEach(() => {
  resetRetireOverrideColumnsFlag();
  for (const m of ['log', 'error', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ES-800 getMemberStatus / suretyProblem', () => {
  it('reads active and retired flags and ignores leading zeros', async () => {
    const db = mkDb({ members: { '5': { isactive: 'N', flg_retire: 'Y' } } });
    expect(await getMemberStatus(db.ds, '0005')).toMatchObject({ exists: true, active: false, retired: true });
  });
  it('an unknown member does not exist', async () => {
    expect((await getMemberStatus(mkDb().ds, '9')).exists).toBe(false);
  });
  it('a surety must exist, be active and not retired', () => {
    expect(suretyProblem('9', { exists: false, active: false, retired: false, name: '' })).toMatch(/not found/);
    expect(suretyProblem('9', { exists: true, active: false, retired: false, name: 'A' })).toMatch(/not active/);
    expect(suretyProblem('9', { exists: true, active: true, retired: true, name: 'A' })).toMatch(/retired/);
    expect(suretyProblem('9', { exists: true, active: true, retired: false, name: 'A' })).toBeNull();
  });
});

describe('ES-800 who may override', () => {
  it('Transaction Auth user may', async () => {
    expect(await canOverrideRetired(mkDb({ users: { '1': { pass_transaction_flag: 'Y' } } }).ds, { id: 1, role: 'clerk' })).toBe(true);
  });
  it('administrator may', async () => {
    expect(await canOverrideRetired(mkDb({ users: { '1': { pass_transaction_flag: 'N' } } }).ds, { id: 1, role: 'administrator' })).toBe(true);
  });
  it('an ordinary clerk may not; nor an unknown or missing user', async () => {
    expect(await canOverrideRetired(mkDb({ users: { '1': { pass_transaction_flag: 'N' } } }).ds, { id: 1, role: 'clerk' })).toBe(false);
    expect(await canOverrideRetired(mkDb().ds, { id: 2, role: 'administrator' })).toBe(false);
    expect(await canOverrideRetired(mkDb().ds, undefined)).toBe(false);
  });
});

describe('ES-800 Application', () => {
  it('an inactive borrower is accepted and the screen gets a notice (the member is activated at payout)', async () => {
    const db = mkDb({ members: { '5': { isactive: 'N' } } });
    const r: any = await mkApp(db).saveLoanApplication(body());
    expect(r.success).toBe(true);
    expect(r.notices.join(' ')).toMatch(/inactive/);
    expect(db.calls.some(([s]) => /UPDATE member_master/.test(s))).toBe(false); // not activated yet
  });

  it('a retired borrower without an override is refused with code MEMBER_RETIRED', async () => {
    const db = mkDb({ members: { '5': { flg_retire: 'Y' } } });
    const err: any = await mkApp(db).saveLoanApplication(body()).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(codeOf(err)).toBe('MEMBER_RETIRED');
    expect(db.qr.query).not.toHaveBeenCalled(); // nothing was written
  });

  it('a retired borrower is accepted with a reason from an administrator, and the override is stored on the case', async () => {
    const db = mkDb({ members: { '5': { flg_retire: 'Y' } }, users: { '1': { pass_transaction_flag: 'N' } } });
    const r: any = await mkApp(db).saveLoanApplication(body({ retireOverrideReason: 'Has farm income' }), { id: 1, username: 'boss', role: 'administrator' });
    expect(r.success).toBe(true);
    const upd = db.qr.query.mock.calls.find((c: any[]) => /SET retire_override_reason/.test(c[0]));
    expect(upd[1].slice(0, 2)).toEqual(['Has farm income', 'boss']);
  });

  it('an ordinary user cannot override (403), even with a reason', async () => {
    const db = mkDb({ members: { '5': { flg_retire: 'Y' } }, users: { '2': { pass_transaction_flag: 'N' } } });
    const err: any = await mkApp(db).saveLoanApplication(body({ retireOverrideReason: 'please' }), { id: 2, username: 'clerk1', role: 'clerk' }).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(db.qr.query).not.toHaveBeenCalled();
  });

  it('an override needs a real reason', async () => {
    const db = mkDb({ members: { '5': { flg_retire: 'Y' } }, users: { '1': { pass_transaction_flag: 'Y' } } });
    await expect(mkApp(db).saveLoanApplication(body({ retireOverrideReason: ' a ' }), { id: 1, role: 'clerk' })).rejects.toThrow(/reason/);
  });

  it('editing a case that already carries an override does not ask again', async () => {
    const db = mkDb({ members: { '5': { flg_retire: 'Y' } }, saved: [{ r: 'Has farm income', b: 'boss' }] });
    // the case exists for the same member, so it is an update
    (db.qr.query as jest.Mock).mockImplementation(async (s: string, p?: any[]) => {
      if (/FROM loan_pending WHERE loancaseno::text = \$1 FOR UPDATE/.test(s)) return [{ loancaseno: '55', mbno: '5' }];
      return db.ds.query(s, p);
    });
    const r: any = await mkApp(db).saveLoanApplication(body({ loanCaseNo: '55' }));
    expect(r.success).toBe(true);
  });

  it('a retired surety is refused, and so is an inactive one, with no override possible', async () => {
    for (const flags of [{ flg_retire: 'Y' }, { isactive: 'N' }]) {
      const db = mkDb({ members: { '5': {}, '8': flags } });
      await expect(mkApp(db).saveLoanApplication(body({ surety1: '8' }))).rejects.toThrow(/Surety|First surety/);
      expect(db.qr.query).not.toHaveBeenCalled();
    }
  });

  it('an active, not retired surety is fine', async () => {
    const db = mkDb({ members: { '5': {}, '8': {} } });
    expect(((await mkApp(db).saveLoanApplication(body({ surety1: '8' }))) as any).success).toBe(true);
  });
});

describe('ES-800 Change Surety', () => {
  it('validateSurety rejects a retired member (an inactive one stays rejected)', async () => {
    const svc = new LoanSuretyService(mkDb({ members: { '8': { flg_retire: 'Y' }, '9': { isactive: 'N' } } }).ds);
    expect((await svc.validateSurety('8')).message).toMatch(/retired/);
    expect((await svc.validateSurety('9')).message).toMatch(/not active/);
  });
  it('validateSurety accepts an active, not retired member', async () => {
    expect(await new LoanSuretyService(mkDb({ members: { '8': {} } }).ds).validateSurety('8')).toEqual({ valid: true });
  });
});

describe('ES-800 Sanction / Disbursement re-check (assertCaseMembersUsable)', () => {
  it('passes for an unknown case, an active borrower and good sureties', async () => {
    await expect(assertCaseMembersUsable(mkDb().ds, '1')).resolves.toBeUndefined();
    const db = mkDb({ members: { '5': {}, '8': {} }, pending: { mbno: '5', g1mbno: '8', g2mbno: '0', retire_override_reason: null } });
    await expect(assertCaseMembersUsable(db.ds, '1')).resolves.toBeUndefined();
  });
  it('an inactive borrower still passes (activated at payout)', async () => {
    const db = mkDb({ members: { '5': { isactive: 'N' } }, pending: { mbno: '5', g1mbno: '0', g2mbno: '0' } });
    await expect(assertCaseMembersUsable(db.ds, '1')).resolves.toBeUndefined();
  });
  it('a retired borrower without an override is refused; with an override it passes', async () => {
    const without = mkDb({ members: { '5': { flg_retire: 'Y' } }, pending: { mbno: '5', g1mbno: '0', g2mbno: '0', retire_override_reason: null } });
    const err: any = await assertCaseMembersUsable(without.ds, '1').catch((e) => e);
    expect(codeOf(err)).toBe('MEMBER_RETIRED');
    const withIt = mkDb({ members: { '5': { flg_retire: 'Y' } }, pending: { mbno: '5', g1mbno: '0', g2mbno: '0', retire_override_reason: 'ok' } });
    await expect(assertCaseMembersUsable(withIt.ds, '1')).resolves.toBeUndefined();
  });
  it('a surety who became retired or inactive after the application is refused, override or not', async () => {
    for (const flags of [{ flg_retire: 'Y' }, { isactive: 'N' }]) {
      const db = mkDb({ members: { '5': {}, '9': flags }, pending: { mbno: '5', g1mbno: '0', g2mbno: '9', retire_override_reason: 'ok' } });
      await expect(assertCaseMembersUsable(db.ds, '1')).rejects.toThrow(/Surety 2/);
    }
  });
});

describe('ES-800 Disbursement activates an inactive borrower', () => {
  it('sets the member active and writes a member_status_log row', async () => {
    const db = mkDb({ members: { '5': { isactive: 'N' } } });
    expect(await activateBorrowerIfInactive(db.ds, '5', '77', 'maker1')).toBe(true);
    expect(db.calls.some(([s, p]) => /UPDATE member_master SET isactive = 'Y'/.test(s) && p[0] === '5')).toBe(true);
    const log = db.calls.find(([s]) => /INSERT INTO member_status_log/.test(s))!;
    expect(log[1]).toEqual(['5', 'Activated automatically: loan case 77 was paid out', 'maker1']);
  });
  it('does nothing for an active member', async () => {
    const db = mkDb({ members: { '5': {} } });
    expect(await activateBorrowerIfInactive(db.ds, '5', '77', 'maker1')).toBe(false);
    expect(db.calls.some(([s]) => /UPDATE member_master/.test(s))).toBe(false);
  });
});

describe('ES-800 wiring (guards against the checks being removed)', () => {
  const read = (p: string) => require('fs').readFileSync(require('path').join(__dirname, '../../../src/modules', p), 'utf8');
  it('Pass re-checks the case members and activates the borrower inside the loan-voucher branch', () => {
    const src = read('transaction/services-v2/pass-transaction.service.ts');
    const branch = src.slice(src.indexOf('LOAN SPECIFIC LOGIC'));
    expect(branch.indexOf('assertCaseMembersUsable(queryRunner')).toBeGreaterThan(-1);
    expect(branch.indexOf('activateBorrowerIfInactive(queryRunner')).toBeGreaterThan(branch.indexOf('assertCaseMembersUsable(queryRunner'));
  });
  it('Sanction re-checks the case members', () => {
    expect(read('loan/services-v2/loan-sanction.service.ts')).toContain('assertCaseMembersUsable(this.dataSource');
  });
  it('the controller hands the signed-in user to the application service', () => {
    expect(read('loan/loan-v2.controller.ts')).toContain('saveLoanApplication(loanData, req?.user)');
  });
});
