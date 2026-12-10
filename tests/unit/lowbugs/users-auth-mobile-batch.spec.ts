import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserManagementService } from '../../../src/modules/admin/services/user-management.service';
import { UserManagementController } from '../../../src/modules/admin/controllers/user-management.controller';
import { IntRangePipe } from '../../../src/common/pipes/query-parse.pipes';
import { AlertBridge } from '../../../src/modules/alerts/alert-bridge';
import { AppService } from '../../../src/app.service';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { InterestController } from '../../../src/modules/interest/interest.controller';
import { LedgerPostingController } from '../../../src/modules/transaction/ledger-posting.controller';
import { MobileAdminController } from '../../../src/modules/mobile/admin/mobile-admin.controller';
import { MobileAdminService } from '../../../src/modules/mobile/admin/mobile-admin.service';
import { AppCodeService, STAFF_VERIFY_MAX_WRONG } from '../../../src/modules/mobile/access/app-code.service';
import { MemberJwtStrategy } from '../../../src/modules/mobile/auth/member-jwt.strategy';
import { MemberTokenService } from '../../../src/modules/mobile/auth/member-token.service';
import { generateSecret, hotp, currentStep } from '../../../src/modules/auth/twofa/totp.util';

/* ---------- admin users: ES-791 792 793 794 958 992 ---------- */
const userRow = (o: any = {}) => ({
  userid: 7, susername: 'bob', userLevel: { userlevel: 'CLERK', userlevelid: 6 }, userlevelid: 6, enableDisable: 'E', email: 'b@x.com', firstName: 'B', lastName: 'C',
  hasExplicitPermissions: false, permissions: [], isEnabled: true, canPassTransactions: true, fullName: 'B C', dateOfCreation: new Date(), forceLogoutAt: null, ...o,
});
function mk(level: any = { userlevelid: 6, userlevel: 'CLERK' }) {
  const qb: any = {
    where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), innerJoin: jest.fn().mockReturnThis(), leftJoinAndSelect: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(),
    getCount: jest.fn().mockResolvedValue(0), getOne: jest.fn().mockResolvedValue(level), getManyAndCount: jest.fn().mockResolvedValue([[userRow()], 1]),
  };
  const um: any = { findOne: jest.fn().mockResolvedValue(userRow()), find: jest.fn().mockResolvedValue([]), save: jest.fn(async (x) => x), query: jest.fn().mockResolvedValue([]), createQueryBuilder: jest.fn(() => qb) };
  const levelRepo: any = { createQueryBuilder: jest.fn(() => qb), find: jest.fn().mockResolvedValue([]) };
  const em: any = { create: jest.fn((_e, x) => ({ ...x, permissions: [] })), save: jest.fn(async (x) => ({ ...x })) };
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), manager: em, query: jest.fn().mockResolvedValue([{ next_id: 8 }]) };
  const ds: any = { createQueryRunner: jest.fn(() => qr), query: jest.fn(async (sql: string) => (/JOIN userlevelmaster/.test(sql) ? [{ userlevel: 'ADMINISTRATOR' }] : [])) };
  const actRepo: any = { create: jest.fn((x) => x), save: jest.fn(async (x) => ({ id: 1, ...x })), findAndCount: jest.fn().mockResolvedValue([[], 0]) };
  const loginTime: any = { find: jest.fn().mockResolvedValue([]), save: jest.fn(), findOne: jest.fn().mockResolvedValue(null) };
  const svc = new UserManagementService(actRepo, um, levelRepo, loginTime, ds, { assertNotReused: async () => undefined, recordHash: async () => undefined, recordCurrent: async () => undefined } as any);
  return { svc, um, qb, actRepo, loginTime };
}
const admin = { role: 'admin', username: 'root', id: 1 };

describe('ES-791 e-mail uniqueness ignores case', () => {
  it('looks the e-mail up with a case-insensitive match', async () => {
    const { svc, um } = mk(); um.find.mockResolvedValue([userRow({ userid: 9 })]);
    await expect(svc.createUser({ username: 'new', password: 'Abcdef1!', role: 'clerk', email: 'ZQA_U1@bank.local' } as any, admin)).rejects.toThrow('Email already exists');
    const op = um.find.mock.calls[0][0].where.email;
    expect(String(op._type).toLowerCase()).toBe('ilike');
  });
  it('wildcards typed in an e-mail are matched literally', async () => {
    const { svc, um } = mk();
    await (svc as any).emailTaken('a_b%c@x.com');
    expect(um.find.mock.calls[0][0].where.email._value).toBe('a\\_b\\%c@x.com');
  });
  it('a user may change the case of their own e-mail', async () => {
    const { svc, um } = mk(); um.find.mockResolvedValue([userRow({ userid: 7 })]);
    await expect((svc as any).emailTaken('B@X.COM', 7)).resolves.toBe(false);
    await expect((svc as any).emailTaken('B@X.COM', 8)).resolves.toBe(true);
  });
  it('blank e-mail is never "taken"', async () => {
    const { svc, um } = mk(); await expect((svc as any).emailTaken('  ')).resolves.toBe(false); expect(um.find).not.toHaveBeenCalled();
  });
});

describe('ES-792 an unrestricted level never gets own window rights on create', () => {
  it('administrator: rights are cleared (empty list), not filled from the level defaults', async () => {
    const { svc, um } = mk({ userlevelid: 1, userlevel: 'ADMINISTRATOR' }); um.findOne.mockResolvedValue(null);
    const replace = jest.spyOn(svc as any, 'replaceUserRights').mockResolvedValue(undefined);
    const defaults = jest.spyOn(svc as any, 'levelDefaultMenuIds').mockResolvedValue([1, 2, 3]);
    await svc.createUser({ username: 'boss', password: 'Abcdef1!', role: 'admin' } as any, admin);
    expect(replace).toHaveBeenCalledWith(expect.anything(), []);
    expect(defaults).not.toHaveBeenCalled();
  });
  it('a clerk still starts from the level defaults', async () => {
    const { svc, um } = mk(); um.findOne.mockResolvedValue(null);
    const replace = jest.spyOn(svc as any, 'replaceUserRights').mockResolvedValue(undefined);
    jest.spyOn(svc as any, 'levelDefaultMenuIds').mockResolvedValue([4, 5]);
    await svc.createUser({ username: 'clerk1', password: 'Abcdef1!', role: 'clerk' } as any, admin);
    expect(replace).toHaveBeenCalledWith(expect.anything(), [4, 5]);
  });
});

describe('ES-793 dead change-password handler is gone', () => {
  it('the controller has no changePassword route', () => {
    expect((UserManagementController.prototype as any).changePassword).toBeUndefined();
  });
});

describe('ES-794 user-name filter escapes wildcards; paging is bounded', () => {
  it.each([['%', '%\\%%'], ['a_b', '%a\\_b%'], ['x\\y', '%x\\\\y%'], ['bob', '%bob%']])('filter %p becomes %p', async (typed, like) => {
    const { svc, qb } = mk(); await svc.findAllUsers(1, 10, undefined, undefined, typed);
    expect(qb.andWhere).toHaveBeenCalledWith('um.susername ILIKE :username', { username: like });
  });
  it.each([[-5, 'limit must be 1 or more'], [0, 'limit must be 1 or more'], [101, 'limit must be 100 or less']])('limit %p is a plain 400', (n, msg) => {
    expect(() => new IntRangePipe('limit', 1, 100).transform(n)).toThrow(msg);
  });
  it('page -3 is a plain 400', () => { expect(() => new IntRangePipe('page', 1, 1000000).transform(-3)).toThrow(BadRequestException); });
});

describe('ES-958 terminate session needs a text user name', () => {
  const ctl = () => { const s: any = { forceLogoutUser: jest.fn().mockResolvedValue({ message: 'ok' }) }; return { c: new UserManagementController(s), s }; };
  it.each([[12], [{ a: 1 }], [['x']], [true]])('%p is 400, never 500', async (v) => {
    const { c, s } = ctl(); await expect(c.forceLogout(v as any)).rejects.toThrow('username must be a text'); expect(s.forceLogoutUser).not.toHaveBeenCalled();
  });
  it('missing is still 400 and a name still goes through', async () => {
    const { c, s } = ctl(); await expect(c.forceLogout(undefined as any)).rejects.toThrow('username is required');
    await c.forceLogout('bob'); expect(s.forceLogoutUser).toHaveBeenCalledWith('bob');
  });
});

describe('ES-992 reading the active sessions changes nothing; activity log cannot be forged', () => {
  afterEach(() => jest.restoreAllMocks());
  const silent = () => { jest.spyOn(AlertBridge, 'get').mockReturnValue({ onlineUserIds: () => new Set<string>() } as any); jest.spyOn(process, 'uptime').mockReturnValue(1000); };
  it('GET active sessions leaves a silent user out without writing', async () => {
    const { svc, um, loginTime } = mk(); silent(); um.find.mockResolvedValue([userRow({ loginStatus: 'Y' })]);
    expect(await svc.getActiveSessions()).toEqual([]);
    expect(um.save).not.toHaveBeenCalled(); expect(loginTime.save).not.toHaveBeenCalled();
  });
  it('the timer closes the silent user\'s open rows and clears the flag', async () => {
    const { svc, um, loginTime } = mk(); silent(); const u = userRow({ loginStatus: 'Y' }); um.find.mockResolvedValue([u]);
    loginTime.find.mockResolvedValue([{ logoutTime: '' }, { logoutTime: '' }]);
    expect(await svc.sweepStaleSessions()).toBe(1);
    expect(loginTime.save).toHaveBeenCalledTimes(2); expect(um.save).toHaveBeenCalledWith(expect.objectContaining({ loginStatus: 'N' }));
  });
  it('the timer leaves online users alone and does nothing right after a restart', async () => {
    const { svc, um } = mk(); jest.spyOn(AlertBridge, 'get').mockReturnValue({ onlineUserIds: () => new Set(['7']) } as any); jest.spyOn(process, 'uptime').mockReturnValue(1000);
    um.find.mockResolvedValue([userRow({ loginStatus: 'Y' })]); expect(await svc.sweepStaleSessions()).toBe(0);
    jest.spyOn(process, 'uptime').mockReturnValue(10); expect(await svc.sweepStaleSessions()).toBe(0);
  });
  it('the activity row stores bounded text', async () => {
    const { svc, actRepo } = mk();
    await svc.logUserActivity(7, { activityType: 'X'.repeat(500), description: 'd'.repeat(5000), ipAddress: '1'.repeat(200), userAgent: 'u'.repeat(5000) } as any);
    const row = actRepo.create.mock.calls[0][0];
    expect(row.activityType).toHaveLength(50); expect(row.description).toHaveLength(1000); expect(row.ipAddress).toHaveLength(64); expect(row.userAgent).toHaveLength(500);
  });
  it('the controller takes the address and browser from the request, not the body', async () => {
    const s: any = { logUserActivity: jest.fn().mockResolvedValue({}) }; const c = new UserManagementController(s);
    await c.logUserActivity(7, { activityType: 'LOGIN', description: 'x', ipAddress: '6.6.6.6', userAgent: 'evil' } as any, { ip: '10.0.0.5', headers: { 'user-agent': 'Chrome' } });
    expect(s.logUserActivity).toHaveBeenCalledWith(7, expect.objectContaining({ ipAddress: '10.0.0.5', userAgent: 'Chrome' }));
  });
});

/* ---------- ES-989 public health ---------- */
describe('ES-989 public health and info give out the minimum', () => {
  const svc = new AppService({ getRepository: () => ({ count: async () => 0 }) } as any);
  it('health: status, version and the day-end flag only', async () => {
    expect(Object.keys(await svc.getHealthCheck()).sort()).toEqual(['dayEndInProgress', 'status', 'version']);
  });
  it('info: no version, environment or clock', () => {
    const i: any = svc.getAppInfo(); expect(i.version).toBeUndefined(); expect(i.environment).toBeUndefined(); expect(i.timestamp).toBeUndefined(); expect(i.status).toBe('running');
  });
});

/* ---------- ES-1004 window rights on read routes ---------- */
describe('ES-1004 read routes carry the window right', () => {
  const actions = (proto: any, m: string) => Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, proto[m]) as string[] | undefined;
  it.each(['previewInterestCalculation', 'previewYearlyFund', 'validateParameters', 'getInterestHistory', 'getCurrentInterestRate'])('interest %s', (m) => {
    expect(actions(InterestController.prototype, m)).toEqual(expect.arrayContaining(['INTEREST_CALC', 'UPDATE_SAVING_INTT']));
  });
  it('ledger posting summary', () => { expect(actions(LedgerPostingController.prototype, 'getSummary')).toEqual(['UPDATION_LEDGER_POSTING']); });
});

/* ---------- ES-917 mobile token + approval ---------- */
const MEMBER_SECRET = 'member-secret-member-secret-member-secret-5678';
const cfg = new ConfigService({ JWT_SECRET: 'staff-secret-staff-secret-staff-secret-1234', JWT_MEMBER_SECRET: MEMBER_SECRET });
describe('ES-917 access token follows its session family', () => {
  const strat = (rows: any[]) => { const ds: any = { query: jest.fn().mockResolvedValue(rows) }; return { s: new MemberJwtStrategy(cfg, ds), ds }; };
  const good = { typ: 'member', aud: 'mobile', mbno: '9', did: 7 } as any;
  it('a token made at sign-in carries the family', async () => {
    const t = await new MemberTokenService(new JwtService({ secret: MEMBER_SECRET })).signAccess('9', 7, 'fam-1');
    expect(new JwtService({ secret: MEMBER_SECRET }).decode(t)).toMatchObject({ did: 7, fid: 'fam-1' });
    const old = await new MemberTokenService(new JwtService({ secret: MEMBER_SECRET })).signAccess('9', 7);
    expect((new JwtService({ secret: MEMBER_SECRET }).decode(old) as any).fid).toBeUndefined();
  });
  it('the family is checked in the same query', async () => {
    const { s, ds } = strat([{ status: 'ACTIVE', revoked: false, session_ok: true }]);
    await expect(s.validate({ ...good, fid: 'fam-1' })).resolves.toEqual({ kind: 'member', mbno: '9', deviceId: 7 });
    expect(ds.query.mock.calls[0][1]).toEqual(['9', 7, 'fam-1']); expect(ds.query.mock.calls[0][0]).toContain('revoked_at IS NULL');
  });
  it('after sign-out the same token is refused', async () => {
    const { s } = strat([{ status: 'ACTIVE', revoked: false, session_ok: false }]);
    await expect(s.validate({ ...good, fid: 'fam-1' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('a token without a family (made before this change) still works until it expires', async () => {
    const { s } = strat([{ status: 'ACTIVE', revoked: false }]); await expect(s.validate(good)).resolves.toBeDefined();
  });
});

const secret = generateSecret();
const appCode = (rows: any = {}) => {
  const dev: any = { appcode_secret_enc: 'enc:' + secret, appcode_wrong: 0, appcode_last_step: null, appcode_locked_until: null, ...rows };
  const ds: any = { query: jest.fn(async (sql: string, p: any[] = []) => {
    if (/^SELECT appcode_secret_enc/.test(sql.trim())) return [{ ...dev }];
    if (/appcode_last_step = \$2/.test(sql)) dev.appcode_last_step = p[1];
    return [];
  }) };
  const svc = new AppCodeService(ds, { decrypt: (v: string) => v.replace(/^enc:/, '') } as any, new JwtService({ secret: 'jwt-secret' }), { log: jest.fn() } as any);
  return { svc, ds, dev };
};
describe('ES-917 a step-up approval covers exactly one action', () => {
  const member = { mbno: '5', deviceId: 9 };
  it('the first use works, the second is refused, a new approval works again', async () => {
    const { svc, dev } = appCode(); const { approval } = await svc.stepUp(member, 'LARGE_STATEMENT', hotp(secret, currentStep()), {} as any);
    await expect(svc.requireApproval(member, 'LARGE_STATEMENT', approval)).resolves.toBeUndefined();
    await expect(svc.requireApproval(member, 'LARGE_STATEMENT', approval)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.requireApproval(member, 'LARGE_STATEMENT', approval)).rejects.toBeInstanceOf(ForbiddenException);
    dev.appcode_last_step = null;
    const second = await svc.stepUp(member, 'LARGE_STATEMENT', hotp(secret, currentStep()), {} as any);
    await expect(svc.requireApproval(member, 'LARGE_STATEMENT', second.approval)).resolves.toBeUndefined();
  });
  it('a wrong-member attempt does not burn the real owner\'s approval', async () => {
    const { svc } = appCode(); const { approval } = await svc.stepUp(member, 'CHANGE_MPIN', hotp(secret, currentStep()), {} as any);
    await expect(svc.requireApproval({ mbno: '6', deviceId: 9 }, 'CHANGE_MPIN', approval)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.requireApproval(member, 'CHANGE_MPIN', approval)).resolves.toBeUndefined();
  });
});

/* ---------- ES-1023 staff verify + approve ---------- */
describe('ES-1023 staff App Code check does not touch the member\'s own counter', () => {
  const writes = (ds: any) => ds.query.mock.calls.filter((c: any[]) => /^\s*UPDATE/i.test(c[0]));
  it('wrong codes from staff never write the member counter or lock', async () => {
    const { svc, ds } = appCode(); for (let i = 0; i < 5; i++) expect(await svc.checkForStaff(1, '5', '000000')).toBe('wrong');
    expect(writes(ds)).toHaveLength(0);
  });
  it('the member can still pass a step-up after staff typed wrong codes', async () => {
    const { svc } = appCode(); for (let i = 0; i < 9; i++) await svc.checkForStaff(1, '5', '000000');
    expect(await svc.check(1, '5', hotp(secret, currentStep()))).toBe('ok');
  });
  it('an accepted staff code is not a replay for the member', async () => {
    const { svc, ds } = appCode(); const code = hotp(secret, currentStep());
    expect(await svc.checkForStaff(1, '5', code)).toBe('ok'); expect(writes(ds)).toHaveLength(0);
    expect(await svc.check(1, '5', code)).toBe('ok');
  });
  it('staff get their own limit per member', async () => {
    const { svc } = appCode(); for (let i = 0; i < STAFF_VERIFY_MAX_WRONG; i++) await svc.checkForStaff(1, '5', '000000');
    expect(await svc.checkForStaff(1, '5', hotp(secret, currentStep()))).toBe('locked');
    expect(await svc.checkForStaff(1, '6', hotp(secret, currentStep()))).toBe('ok'); // another member is not affected
  });
  it('the route carries the Control Center right', () => {
    expect(Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, MobileAdminController.prototype.verifyAppCode)).toEqual(['MOBILE_CONTROL_CENTER']);
  });
});

describe('ES-1023 approving an activation request is atomic', () => {
  function admin2(initial = 'NEW') {
    const req: any = { id: 3, mbno: '5', status: initial };
    const ds: any = { query: jest.fn(async (sql: string, p: any[] = []) => {
      if (/^SELECT id, mbno::text AS mbno, status FROM mobile_activation_request/.test(sql.trim())) return [{ ...req }];
      if (/RETURNING id/.test(sql)) { // the guarded claim: only the first caller wins
        if (['NEW', 'CALLED_BACK'].includes(req.status)) { req.status = p[1]; return [[{ id: 3 }], 1]; }
        return [[], 0];
      }
      if (/SET status = \$2, handled_by = NULL/.test(sql)) { req.status = p[1]; return []; }
      return [];
    }) };
    const activation: any = { issueCode: jest.fn().mockResolvedValue({ code: '123456' }) };
    const svc = new MobileAdminService(ds, {} as any, activation, {} as any, {} as any, { log: jest.fn() } as any);
    return { svc, activation, req, ds };
  }
  it('two approvals at once issue one code; the other is told it is closed', async () => {
    const { svc, activation } = admin2();
    const r = await Promise.allSettled([svc.approveRequest(3, 'a'), svc.approveRequest(3, 'b')]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((r.find((x) => x.status === 'rejected') as any).reason).toBeInstanceOf(BadRequestException);
    expect(activation.issueCode).toHaveBeenCalledTimes(1);
  });
  it('approve and reject cannot both succeed', async () => {
    const { svc, activation } = admin2();
    await svc.approveRequest(3, 'a'); await expect(svc.rejectRequest(3, 'b')).rejects.toBeInstanceOf(BadRequestException); expect(activation.issueCode).toHaveBeenCalledTimes(1);
  });
  it('a closed request issues nothing', async () => {
    const { svc, activation } = admin2('REJECTED'); await expect(svc.approveRequest(3, 'a')).rejects.toBeInstanceOf(BadRequestException); expect(activation.issueCode).not.toHaveBeenCalled();
  });
  it('if issuing the code fails the request goes back to where it was', async () => {
    const { svc, activation, req } = admin2('CALLED_BACK'); activation.issueCode.mockRejectedValue(new Error('boom'));
    await expect(svc.approveRequest(3, 'a')).rejects.toThrow('boom'); expect(req.status).toBe('CALLED_BACK');
  });
});
