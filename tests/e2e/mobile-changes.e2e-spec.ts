/**
 * "Change my details" (PRF-03) in-process against the real dev database, with the real desktop member save. The three members are made
 * here and deleted again; no other member record is touched. The switch `changes` is NOT changed in the database: it is played by a spy.
 *   npx jest --config tests/e2e/jest-e2e.json --rootDir . tests/e2e/mobile-changes.e2e-spec.ts --forceExit
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule, getDataSourceToken } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import * as path from 'path';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { buildValidationException } from '../../src/common/validation/friendly-validation';
import { AuthService } from '../../src/modules/auth/auth.service';
import { MemberCrudService } from '../../src/modules/member/services-v2/member-crud.service';
import { AppCodeService } from '../../src/modules/mobile/access/app-code.service';
import { MemberDirectoryService } from '../../src/modules/mobile/access/member-directory.service';
import { MobileCryptoService, sha256 } from '../../src/modules/mobile/access/mobile-crypto';
import { MobileAuditInterceptor } from '../../src/modules/mobile/audit/mobile-audit.interceptor';
import { MobileAuditService } from '../../src/modules/mobile/audit/mobile-audit.service';
import { MemberJwtGuard } from '../../src/modules/mobile/auth/member-jwt.guard';
import { MemberJwtStrategy } from '../../src/modules/mobile/auth/member-jwt.strategy';
import { resolveMemberSecret } from '../../src/modules/mobile/auth/member-secret';
import { MemberTokenService } from '../../src/modules/mobile/auth/member-token.service';
import { ChangeRequestService } from '../../src/modules/mobile/changes/change-request.service';
import { GRACE_MS } from '../../src/modules/mobile/changes/change.types';
import { MemberChangeController } from '../../src/modules/mobile/changes/member-change.controller';
import { StaffChangeController } from '../../src/modules/mobile/changes/staff-change.controller';
import { FeatureFlagService } from '../../src/modules/mobile/data/feature-flag.service';
import { MemberEtagInterceptor } from '../../src/modules/mobile/data/response-cache.interceptor';
import { MobileThrottlerGuard } from '../../src/modules/mobile/security/mobile-throttler.guard';
import { MOBILE_DS } from '../../src/modules/mobile/mobile.constants';

jest.setTimeout(30000);
process.env.MOBILE_CHANGES_PER_DAY = '3';
process.env.MOBILE_CHANGE_WAIT_HOURS = '24';

const MEMBERS = ['9999990001', '9999990002', '9999990003'];
const PHONES = ['6999990001', '6999990002', '6999990003'];
const NEW_PHONE = '6999990009';

describe('Change my details (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let on: jest.SpyInstance;
  let service: ChangeRequestService;
  const rights = jest.fn();
  /** two different staff users */
  const users: Array<{ id: number; name: string }> = [];
  const who: Array<{ mbno: string; token: string; deviceId: number }> = [];
  let keys = 0;
  const key = () => `e2e-change-${Date.now()}-${++keys}`;
  const approval = (member = 0, act = 'CHANGE_REQUEST') =>
    app.get(JwtService).signAsync({ typ: 'stepup', mbno: who[member].mbno, did: who[member].deviceId, act, jti: randomUUID() }, { expiresIn: '2m' });

  const call = (method: 'get' | 'post', url: string, member = 0) =>
    request(app.getHttpServer())[method]('/api/v1/mobile/changes' + url).set('Authorization', `Bearer ${who[member].token}`);
  const ask = async (body: object, k = key(), member = 0) => call('post', '', member).set('Idempotency-Key', k).set('X-Step-Up-Approval', await approval(member)).send(body);
  const asked = async (body: object, member = 0) => { const r = await ask(body, key(), member); expect(r.status).toBe(201); return r.body.data; };
  const staff = (method: 'get' | 'post', url: string, body?: object, user = 0) => request(app.getHttpServer())[method]('/api/v1/admin/mobile/changes' + url).set('x-test-user', String(user)).send(body);
  const seen = async (id: string, user = 0) => (await staff('get', `/${id}`, undefined, user).expect(200)).body.data;
  const callBack = (id: string, member = 0, user = 0) => staff('post', `/${id}/called-back`, { phone: PHONES[member] }, user);
  const approve = async (id: string, user = 1, more: object = {}) => staff('post', `/${id}/approve`, { version: (await seen(id)).version, ...more }, user);
  const approved = async (body: object) => {
    const { id } = await asked(body);
    await callBack(id).expect(200);
    const r = await approve(id, 1, { paper: true });
    expect([r.status, r.body.data?.status]).toEqual([200, 'WAITING']);
    return id as string;
  };
  const due = (id: string) => ds.query(`UPDATE mobile_change SET due_at = now() - interval '1 second' WHERE request_id = $1`, [id]);
  const master = async (member = 0) => (await ds.query(`SELECT * FROM member_master WHERE mbno = $1`, [MEMBERS[member]]))[0];
  const one = async (id: string, member = 0) => (await call('get', `/${id}`, member).expect(200)).body.data;
  const code = (r: any) => [r.status, r.body.code];
  const reachable = (since: Date) => { (service as any).reachableSince = since; };

  const clean = async () => {
    for (const mbno of MEMBERS) for (const t of ['mobile_request', 'mobile_audit_log', 'mobile_activation_code', 'mobile_device', 'mobile_account', 'member_master']) await ds.query(`DELETE FROM ${t} WHERE mbno = $1`, [mbno]);
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: path.join(__dirname, '..', '..', '.env') }),
        PassportModule,
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 1000 }]),
        JwtModule.registerAsync({ inject: [ConfigService], useFactory: (c: ConfigService) => ({ secret: resolveMemberSecret(c), signOptions: { expiresIn: '15m' } }) }),
        TypeOrmModule.forRootAsync({
          name: MOBILE_DS,
          inject: [ConfigService],
          useFactory: (c: ConfigService) => ({
            name: MOBILE_DS, type: 'postgres' as const, host: c.get<string>('DB_HOST', 'localhost'), port: Number(c.get('DB_PORT', 5432)),
            username: c.get<string>('DB_USERNAME'), password: c.get<string>('DB_PASSWORD'), database: c.get<string>('DB_DATABASE'), entities: [], synchronize: false,
          }),
        }),
      ],
      controllers: [MemberChangeController, StaffChangeController],
      providers: [
        ChangeRequestService, FeatureFlagService, MobileAuditService, MobileAuditInterceptor, MemberEtagInterceptor, MemberJwtStrategy, MemberJwtGuard, MemberTokenService,
        MobileCryptoService, AppCodeService, MemberDirectoryService,
        { provide: AuthService, useValue: { getAllowedActions: rights } },
        // the real desktop save; an edit only uses the connection
        { provide: MemberCrudService, inject: [getDataSourceToken(MOBILE_DS)], useFactory: (d: DataSource) => new MemberCrudService(null as any, null as any, d, null as any, null as any, null as any) },
      ],
    }).overrideGuard(MobileThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use((req: any, _res: any, next: any) => { if (req.originalUrl.includes('/admin/')) { const u = users[Number(req.headers['x-test-user'] ?? 0)]; req.user = { id: u.id, username: u.name }; } next(); });
    app.useGlobalPipes(new ValidationPipe({ exceptionFactory: buildValidationException, whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    ds = app.get<DataSource>(getDataSourceToken(MOBILE_DS));
    service = app.get(ChangeRequestService);
    on = jest.spyOn(app.get(FeatureFlagService), 'isOn').mockResolvedValue(true);
    (await ds.query(`SELECT userid FROM usermaster ORDER BY userid LIMIT 2`)).forEach((u: any, i: number) => users.push({ id: Number(u.userid), name: `E2EStaff${i}` }));

    const [used] = await ds.query(`SELECT count(*)::int AS n FROM member_master WHERE (mbno = ANY($1) AND COALESCE(f_name, '') <> 'E2ECHANGE') OR phoneno = ANY($2) AND NOT mbno = ANY($1)`, [MEMBERS, [...PHONES, NEW_PHONE]]);
    if (used.n || users.length < 2) throw new Error('the member numbers or phone numbers of this test are in use, or there are not two staff users');
    await clean();
    const [office] = await ds.query(`SELECT officeno, wingno FROM division_master ORDER BY officeno LIMIT 1`);
    for (const [i, mbno] of MEMBERS.entries()) {
      await ds.query(
        `INSERT INTO member_master (mbno, f_name, l_name, officeno, wingno, phoneno, present_address, permanent_address, nominee_name, nominee_relation, nominee_address, isactive, dob, dor, gross_salary, remarks)
         VALUES ($1, 'E2ECHANGE', 'TEST', $2, $3, $4, 'Old Street 1', 'Village 9', 'SITA OLD', 'Wife', 'Old Street 1', 'Y', '1985-06-15', '1900-01-01', 12345.67, 'keep me')`,
        [mbno, office.officeno, office.wingno, PHONES[i]],
      );
      await ds.query(`INSERT INTO mobile_account (mbno, status, mpin_hash, activated_at) VALUES ($1, 'ACTIVE', 'x', now())`, [mbno]);
      const [d] = await ds.query(`INSERT INTO mobile_device (mbno, device_id_hash) VALUES ($1, $2) RETURNING id`, [mbno, sha256('e2e-changes')]);
      who.push({ mbno, deviceId: Number(d.id), token: await app.get(MemberTokenService).signAccess(mbno, Number(d.id)) });
    }
  }, 60000);

  beforeEach(() => { on.mockResolvedValue(true); rights.mockReset().mockResolvedValue(null); reachable(new Date(Date.now() - 5 * GRACE_MS)); });
  afterEach(async () => {
    for (const [i, mbno] of MEMBERS.entries()) {
      await ds.query(`DELETE FROM mobile_request WHERE mbno = $1`, [mbno]);
      await ds.query(`DELETE FROM mobile_activation_code WHERE mbno = $1`, [mbno]);
      await ds.query(`UPDATE mobile_account SET status = 'ACTIVE' WHERE mbno = $1`, [mbno]);
      await ds.query(`UPDATE mobile_device SET revoked = false WHERE mbno = $1`, [mbno]);
      await ds.query(`UPDATE member_master SET phoneno = $2, present_address = 'Old Street 1', nominee_name = 'SITA OLD', nominee_relation = 'Wife', nominee_address = 'Old Street 1', declare_date = NULL, remarks = 'keep me' WHERE mbno = $1`, [mbno, PHONES[i]]);
    }
  });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the audit is written after the answer
    if (ds) await clean();
    await app?.close();
  });

  it('phone: asked, called, approved by a second person, waits 24 hours, then changes once and nothing else changes', async () => {
    const before = await master();
    const made = await asked({ what: 'phone', phone: NEW_PHONE, why: 'new  SIM' });
    expect(made).toEqual({
      id: expect.any(String), what: 'phone', now: { value: 'XXXXXX0001', relation: null }, next: { value: 'XXXXXX0009', relation: null }, why: 'new SIM', status: 'SENT', sentAt: expect.any(String),
      calledBackAt: null, approvedAt: null, takesEffectAt: null, changedAt: null, refusedAt: null, refusedCode: null, refusedReason: null, stoppedAt: null, canStop: true,
    });
    expect(await seen(made.id)).toMatchObject({ now: { value: PHONES[0] }, next: { value: NEW_PHONE }, phone: PHONES[0], phoneStatus: 'OK', accessOk: true });
    expect(code(await approve(made.id))).toEqual([409, 'CHANGE_CHANGED']); // no approval without a call
    expect(code(await staff('post', `/${made.id}/called-back`, { phone: NEW_PHONE }))).toEqual([409, 'PHONE_CHANGED']); // never the new number
    await callBack(made.id).expect(200);
    expect(await one(made.id)).toMatchObject({ status: 'CALLED_BACK', calledBackAt: expect.any(String), takesEffectAt: null });
    expect(code(await approve(made.id, 0))).toEqual([409, 'SECOND_PERSON_NEEDED']);
    expect((await approve(made.id, 1)).body.data).toMatchObject({ status: 'WAITING', approvedBy: 'E2EStaff1', calledBy: 'E2EStaff0' });
    const waiting = await one(made.id);
    expect(waiting).toMatchObject({ status: 'CALLED_BACK', canStop: true });
    expect((Date.parse(waiting.takesEffectAt) - Date.parse(waiting.approvedAt)) / 3600000).toBeCloseTo(24, 1);

    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]); // not before its time
    await due(made.id);
    await Promise.all([service.sweep(), (service as any).apply(made.id), (service as any).apply(made.id)]);
    expect(await one(made.id)).toMatchObject({ status: 'CHANGED', changedAt: expect.any(String), takesEffectAt: null, canStop: false, now: { value: 'XXXXXX0001' } });
    expect(await master()).toEqual({ ...before, phoneno: NEW_PHONE, compulsory_deposit: expect.anything(), share_amount: expect.anything(), cast_category: '' });
    const audit = await ds.query(`SELECT 1 FROM mobile_audit_log WHERE mbno = $1 AND event = 'CHANGE_APPLIED'`, [MEMBERS[0]]);
    expect(audit).toHaveLength(1);
    expect(code(await call('post', `/${made.id}/stop`))).toEqual([409, 'CHANGE_ENDED']);
  });

  it('address: one person may do both, and it changes at once', async () => {
    const { id } = await asked({ what: 'address', address: 'New Street 2' });
    await callBack(id).expect(200);
    expect((await approve(id, 0)).body.data).toMatchObject({ status: 'CHANGED', now: { value: 'Old Street 1' }, next: { value: 'New Street 2' } });
    expect(await master()).toMatchObject({ present_address: 'New Street 2', permanent_address: 'Village 9', remarks: 'keep me' });
  });

  it('nominee: needs the signed form; the old address goes and the declaration date is set', async () => {
    const { id } = await asked({ what: 'nominee', nominee: 'Ravi New', relation: 'son' });
    await callBack(id).expect(200);
    expect(code(await approve(id, 1))).toEqual([409, 'PAPER_MISSING']);
    expect((await approve(id, 1, { paper: true })).body.data.status).toBe('WAITING');
    await due(id);
    await service.sweep();
    expect(await one(id)).toMatchObject({ status: 'CHANGED', now: { value: 'SITA OLD', relation: 'Wife' }, next: { value: 'Ravi New', relation: 'Son' } });
    const m = await master();
    expect(m).toMatchObject({ nominee_name: 'Ravi New', nominee_relation: 'Son', nominee_address: null });
    expect(m.declare_date).toBeTruthy();
  });

  it('another member never sees or stops the request: 404, the same as for one that does not exist', async () => {
    const { id } = await asked({ what: 'address', address: 'New Street 2' });
    for (const x of [id, '999999999999', 'abc', '1%20OR%201=1', '9'.repeat(40)]) for (const r of [await call('get', `/${x}`, 1), await call('post', `/${x}/stop`, 1)]) expect(code(r)).toEqual([404, 'CHANGE_NOT_FOUND']);
    expect((await call('get', '', 1).expect(200)).body.data).toEqual({ changes: [], nextCursor: null });
    expect((await one(id)).status).toBe('SENT');
    expect((await ask({ what: 'address', address: 'New Street 2', mbno: MEMBERS[1] })).status).toBe(400); // no member number from outside
    for (const r of [await request(app.getHttpServer()).get('/api/v1/mobile/changes'), await request(app.getHttpServer()).post(`/api/v1/mobile/changes/${id}/stop`)]) expect(r.status).toBe(401);
  });

  it('needs an App Code approval of this member, this phone and this action, once', async () => {
    const body = { what: 'address', address: 'New Street 2' };
    const send = (a?: string) => { const r = call('post', '').set('Idempotency-Key', key()); return (a ? r.set('X-Step-Up-Approval', a) : r).send(body); };
    for (const a of [undefined, 'nonsense', await approval(1), await approval(0, 'CHANGE_MPIN')]) expect(code(await send(a))).toEqual([403, 'APPCODE_REQUIRED']);
    expect((await call('get', '')).body.data.changes).toEqual([]);
    const once = await approval();
    await send(once).expect(201);
    expect(code(await call('post', '').set('Idempotency-Key', key()).set('X-Step-Up-Approval', once).send({ what: 'phone', phone: NEW_PHONE }))).toEqual([403, 'APPCODE_REQUIRED']);
  });

  it('the same key never makes two requests; one open request per detail; three a day', async () => {
    const body = { what: 'phone', phone: NEW_PHONE };
    const k = key();
    const a = await approval();
    const same = await Promise.all([1, 2, 3, 4].map(() => call('post', '').set('Idempotency-Key', k).set('X-Step-Up-Approval', a).send(body)));
    expect(new Set(same.map((r) => `${r.status} ${r.body.data?.id}`)).size).toBe(1); // the repeat works with the used approval
    expect(same[0].status).toBe(201);
    expect(code(await ask({ what: 'phone', phone: '6999990008' }, k))).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect(code(await ask({ what: 'phone', phone: '6999990008' }))).toEqual([409, 'CHANGE_OPEN']);
    expect(code(await ask({ what: 'address', address: 'Old Street 1' }))).toEqual([409, 'CHANGE_SAME']);
    expect(code(await call('post', '').send(body))).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    expect(code(await ask(body, 'short'))).toEqual([400, 'IDEMPOTENCY_KEY_INVALID']);
    await call('post', `/${same[0].body.data.id}/stop`).expect(200);
    const again = await Promise.all([1, 2].map(() => ask(body)));
    expect(again.map((r) => r.status).sort()).toEqual([201, 409]);
    await asked({ what: 'address', address: 'New Street 2' });
    expect(code(await ask({ what: 'nominee', nominee: 'Ravi New', relation: 'Son' }))).toEqual([429, 'CHANGE_DAILY_LIMIT']);
    const p1 = (await call('get', '?limit=2')).body.data;
    const p2 = (await call('get', `?limit=2&cursor=${p1.nextCursor}`)).body.data;
    expect([p1.changes.length, p2.changes.length, p2.nextCursor]).toEqual([2, 1, null]);
  });

  it('stopped during the wait: nothing changes; stopping twice is fine; stop and take effect at the same moment give one result', async () => {
    const id = await approved({ what: 'phone', phone: NEW_PHONE });
    await call('post', `/${id}/stop`).expect(200);
    expect((await call('post', `/${id}/stop`).expect(200)).body.data).toMatchObject({ status: 'STOPPED', stoppedAt: expect.any(String), canStop: false, takesEffectAt: null });
    await due(id);
    await (service as any).apply(id);
    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]);

    const race = await approved({ what: 'phone', phone: NEW_PHONE });
    await due(race);
    const [stop] = await Promise.all([call('post', `/${race}/stop`), service.sweep()]);
    expect([(await one(race)).status, (await master()).phoneno, stop.status]).toEqual(stop.status === 200 ? ['STOPPED', PHONES[0], 200] : ['CHANGED', NEW_PHONE, 409]);
  });

  it('a detail that staff changed in the meantime is not overwritten; the request comes back to staff', async () => {
    const id = await approved({ what: 'phone', phone: NEW_PHONE });
    await ds.query(`UPDATE member_master SET phoneno = '6999990007' WHERE mbno = $1`, [MEMBERS[0]]);
    await due(id);
    await service.sweep();
    expect((await master()).phoneno).toBe('6999990007');
    expect(await seen(id)).toMatchObject({ status: 'SENT', problem: 'CHANGED', changedSince: true, now: { value: '6999990007' }, calledBy: null, approvedBy: null });
    expect(await one(id)).toMatchObject({ status: 'SENT', calledBackAt: null, takesEffectAt: null, canStop: true });

    // changed between the look and the approval, and between the call and the approval
    const addr = (await asked({ what: 'address', address: 'New Street 2' })).id;
    await staff('post', `/${addr}/called-back`, { phone: '6999990007' }).expect(200);
    const { version } = await seen(addr);
    await ds.query(`UPDATE member_master SET present_address = 'Staff Street 3' WHERE mbno = $1`, [MEMBERS[0]]);
    expect(code(await staff('post', `/${addr}/approve`, { version }))).toEqual([409, 'CHANGE_CHANGED']);
    await ds.query(`UPDATE member_master SET phoneno = $2 WHERE mbno = $1`, [MEMBERS[0], PHONES[0]]);
    expect(code(await approve(addr))).toEqual([409, 'PHONE_CHANGED']);
    expect((await master()).present_address).toBe('Staff Street 3');
  });

  it('a colleague who saves another field at the same moment loses nothing', async () => {
    const id = await approved({ what: 'phone', phone: NEW_PHONE });
    await due(id);
    const crud = app.get(MemberCrudService);
    const real = crud.saveMemberMaster.bind(crud);
    // the other save lands between the reading and the writing of this one
    const spy = jest.spyOn(crud, 'saveMemberMaster').mockImplementationOnce((d: any, by: any, hook: any) =>
      real(d, by, async (runner, basis) => { await ds.query(`UPDATE member_master SET remarks = 'by a colleague' WHERE mbno = $1`, [MEMBERS[0]]); await hook(runner, basis); }));
    await service.sweep();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    expect(await master()).toMatchObject({ phoneno: NEW_PHONE, remarks: 'by a colleague' });
  });

  it('a stolen phone: when the access changes during the wait, the request ends and nothing changes', async () => {
    const events: Array<() => Promise<unknown>> = [
      () => ds.query(`UPDATE mobile_device SET revoked = true WHERE mbno = $1`, [MEMBERS[0]]), // signed out everywhere, or a new phone activated
      () => ds.query(`INSERT INTO mobile_activation_code (mbno, code_hash, issued_by, expires_at) VALUES ($1, 'x', 'e2e', now())`, [MEMBERS[0]]), // new code or MPIN reset
      () => ds.query(`UPDATE mobile_account SET status = 'BLOCKED' WHERE mbno = $1`, [MEMBERS[0]]),
    ];
    for (const happens of events) {
      const id = await approved({ what: 'phone', phone: NEW_PHONE });
      await happens();
      expect((await seen(id)).accessOk).toBe(false);
      await due(id);
      await (service as any).apply(id); // even when the clean-up has not run yet
      expect((await master()).phoneno).toBe(PHONES[0]);
      await service.sweep();
      await ds.query(`UPDATE mobile_account SET status = 'ACTIVE' WHERE mbno = $1`, [MEMBERS[0]]);
      await ds.query(`UPDATE mobile_device SET revoked = false WHERE mbno = $1`, [MEMBERS[0]]);
      await ds.query(`DELETE FROM mobile_activation_code WHERE mbno = $1`, [MEMBERS[0]]);
      expect(await one(id)).toMatchObject({ status: 'REFUSED', refusedCode: 'ACCESS_CHANGED', refusedReason: expect.any(String) });
      expect((await master()).phoneno).toBe(PHONES[0]);
    }
  });

  it('no usable registered number: no call, no approval, only refusing', async () => {
    const { id } = await asked({ what: 'address', address: 'New Street 2' });
    await ds.query(`UPDATE member_master SET phoneno = '9999999999' WHERE mbno = $1`, [MEMBERS[0]]);
    expect(code(await staff('post', `/${id}/called-back`, { phone: '9999999999' }))).toEqual([409, 'PHONE_NOT_USABLE']);
    await staff('post', `/${id}/refuse`, { reason: ' ' }).expect(400);
    await staff('post', `/${id}/refuse`, { reason: 'Please visit the office.' }).expect(200);
    expect(await one(id)).toMatchObject({ status: 'REFUSED', refusedCode: 'OFFICE', refusedReason: 'Please visit the office.', canStop: false });
    expect(code(await staff('post', `/${id}/refuse`, { reason: 'again' }))).toEqual([409, 'CHANGE_CHANGED']);
  });

  it('the rules of the desktop save hold: a number of another member is refused, also when it is taken during the wait', async () => {
    const { id } = await asked({ what: 'phone', phone: PHONES[1] });
    await callBack(id).expect(200);
    expect(code(await approve(id))).toEqual([409, 'PHONE_TAKEN']);
    expect(JSON.stringify(await one(id))).not.toContain(MEMBERS[1]); // the member is not told whose number it is
    await call('post', `/${id}/stop`).expect(200);

    const later = await approved({ what: 'phone', phone: NEW_PHONE });
    await ds.query(`UPDATE member_master SET phoneno = $2 WHERE mbno = $1`, [MEMBERS[1], NEW_PHONE]);
    await due(later);
    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]);
    expect(await seen(later)).toMatchObject({ status: 'SENT', problem: 'RULES', problemText: expect.stringContaining('already registered') });
  });

  it('the server was off when the time ended: one more hour to stop it, then it changes; switched off: nothing takes effect', async () => {
    const id = await approved({ what: 'phone', phone: NEW_PHONE });
    await due(id);
    reachable(new Date(Date.now() + 1000)); // started after the time had passed
    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]);
    expect(Date.parse((await one(id)).takesEffectAt)).toBeGreaterThan(Date.now() + GRACE_MS - 60000);
    on.mockResolvedValue(false);
    reachable(new Date(Date.now() - 5 * GRACE_MS));
    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]);
    on.mockResolvedValue(true);
    reachable(new Date(Date.now() - 5 * GRACE_MS));
    await service.sweep();
    expect((await master()).phoneno).toBe(NEW_PHONE);
  });

  it('approving needs the right to Member Master, also at the moment it takes effect', async () => {
    const { id } = await asked({ what: 'phone', phone: NEW_PHONE });
    rights.mockResolvedValue(['MOBILE_CONTROL_CENTER']);
    await callBack(id).expect(200);
    expect((await seen(id)).mayApprove).toBe(false);
    expect(code(await approve(id))).toEqual([403, 'MENU_RIGHT_REQUIRED']);
    rights.mockResolvedValue(['MOBILE_CONTROL_CENTER', 'MEMBER_MASTER']);
    expect((await approve(id)).status).toBe(200);
    rights.mockResolvedValue([]);
    await due(id);
    await service.sweep();
    expect((await master()).phoneno).toBe(PHONES[0]);
    expect(await seen(id)).toMatchObject({ status: 'SENT', problem: 'APPROVER' });
  });

  it('switch off: member routes are 404; the list, the audit and the answers to the member hold nothing private', async () => {
    const { id } = await asked({ what: 'phone', phone: NEW_PHONE, why: 'Secret words' });
    const rows = (await staff('get', '?limit=500').expect(200)).body.data;
    expect(rows.changes.find((c: any) => c.id === id)).toEqual({ id, mbno: MEMBERS[0], name: 'E2ECHANGE TEST', what: 'phone', status: 'SENT', sentAt: expect.any(String), problem: null });
    await callBack(id).expect(200);
    await staff('post', `/${id}/refuse`, { reason: 'Secret reason' }).expect(200);
    expect(JSON.stringify((await call('get', '')).body)).not.toMatch(/E2EStaff|699999/);
    on.mockResolvedValue(false);
    for (const r of [await call('get', ''), await call('get', `/${id}`), await call('post', `/${id}/stop`), await ask({ what: 'phone', phone: NEW_PHONE })]) expect(code(r)).toEqual([404, 'FEATURE_DISABLED']);
    await new Promise((r) => setTimeout(r, 300));
    const audit: any[] = await ds.query(`SELECT * FROM mobile_audit_log WHERE mbno = $1`, [MEMBERS[0]]);
    const events = audit.map((x) => x.event);
    for (const e of ['CHANGE_ASKED', 'CHANGE_STOPPED', 'STAFF_CHANGE_CALLED', 'STAFF_CHANGE_APPROVED', 'STAFF_CHANGE_REFUSED', 'CHANGE_APPLIED', 'CHANGE_HANDED_BACK', 'CHANGE_ENDED_ACCESS']) expect(events).toContain(e);
    expect(JSON.stringify(audit)).not.toMatch(/secret|699999|street|sita|ravi/i);
  });
});
