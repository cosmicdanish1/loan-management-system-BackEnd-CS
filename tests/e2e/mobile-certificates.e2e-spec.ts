/**
 * Certificates (DOC-03, DOC-04) in-process against the real dev database. Three test members without mobile access get a temporary
 * account; everything made here is deleted again. The switch `certificates` is NOT changed in the database: it is played by a spy.
 *   npx jest --config tests/e2e/jest-e2e.json --rootDir . tests/e2e/mobile-certificates.e2e-spec.ts --forceExit
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule, getDataSourceToken } from '@nestjs/typeorm';
import * as path from 'path';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { buildValidationException } from '../../src/common/validation/friendly-validation';
import { AuthService } from '../../src/modules/auth/auth.service';
import { MemberBalanceService } from '../../src/modules/member/services-v2/member-balance.service';
import { sha256 } from '../../src/modules/mobile/access/mobile-crypto';
import { MobileAuditInterceptor } from '../../src/modules/mobile/audit/mobile-audit.interceptor';
import { MobileAuditService } from '../../src/modules/mobile/audit/mobile-audit.service';
import { MemberJwtGuard } from '../../src/modules/mobile/auth/member-jwt.guard';
import { MemberJwtStrategy } from '../../src/modules/mobile/auth/member-jwt.strategy';
import { resolveMemberSecret } from '../../src/modules/mobile/auth/member-secret';
import { MemberTokenService } from '../../src/modules/mobile/auth/member-token.service';
import { CertificateRequestService } from '../../src/modules/mobile/certificates/certificate-request.service';
import { MemberCertificateController } from '../../src/modules/mobile/certificates/member-certificate.controller';
import { StaffCertificateController } from '../../src/modules/mobile/certificates/staff-certificate.controller';
import { FeatureFlagService } from '../../src/modules/mobile/data/feature-flag.service';
import { MemberEtagInterceptor } from '../../src/modules/mobile/data/response-cache.interceptor';
import { MobileThrottlerGuard } from '../../src/modules/mobile/security/mobile-throttler.guard';
import { MOBILE_DS } from '../../src/modules/mobile/mobile.constants';

jest.setTimeout(30000);
process.env.MOBILE_CERTIFICATES_PER_DAY = '3';

const paper = (words: string) => Buffer.from(`%PDF-1.4\n% ${words}\n%%EOF\n`);
const LOANS = `EXISTS (SELECT 1 FROM loan_master l WHERE l.mbno = m.mbno AND CAST(l.balance AS numeric) > 0)`;

describe('Certificates (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let on: jest.SpyInstance;
  let userId: number;
  const rights = jest.fn();
  /** 0 and 1 have no running loan, 2 has one */
  const who: Array<{ mbno: string; token: string }> = [];
  let keys = 0;
  const key = () => `e2e-certificate-${Date.now()}-${++keys}`;

  const call = (method: 'get' | 'post', url: string, member = 0) =>
    request(app.getHttpServer())[method]('/api/v1/mobile/certificates' + url).set('Authorization', `Bearer ${who[member].token}`);
  const ask = (body: object = { kind: 'balance', purpose: 'bank' }, k = key(), member = 0) => call('post', '', member).set('Idempotency-Key', k).send(body);
  const list = async (member = 0) => (await call('get', '', member).expect(200)).body.data.certificates;
  const staff = (method: 'get' | 'post', url: string, body?: object) => request(app.getHttpServer())[method]('/api/v1/admin/mobile/certificates' + url).send(body);
  const upload = (id: string, file: Buffer) => request(app.getHttpServer()).post(`/api/v1/admin/mobile/certificates/${id}/scan`).attach('file', file, 'scan.pdf');
  const finish = async (id: string, file: Buffer) => {
    const { scan } = (await upload(id, file).expect(200)).body.data;
    return (await staff('post', `/${id}/give`, { version: scan.version }).expect(200)).body.data;
  };
  const code = (r: any) => [r.status, r.body.code];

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
      controllers: [MemberCertificateController, StaffCertificateController],
      providers: [
        CertificateRequestService, FeatureFlagService, MobileAuditService, MobileAuditInterceptor, MemberEtagInterceptor, MemberJwtStrategy, MemberJwtGuard, MemberTokenService,
        { provide: AuthService, useValue: { getAllowedActions: rights } },
        { provide: MemberBalanceService, inject: [getDataSourceToken(MOBILE_DS)], useFactory: (d: DataSource) => new MemberBalanceService(d) },
      ],
    }).overrideGuard(MobileThrottlerGuard).useValue({ canActivate: () => true }).compile(); // 10 PDFs a minute is too few for this file
    app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use((req: any, _res: any, next: any) => { if (req.originalUrl.includes('/admin/')) req.user = { id: userId, username: 'E2EStaff' }; next(); });
    app.useGlobalPipes(new ValidationPipe({ exceptionFactory: buildValidationException, whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    ds = app.get<DataSource>(getDataSourceToken(MOBILE_DS));
    on = jest.spyOn(app.get(FeatureFlagService), 'isOn').mockResolvedValue(true);
    userId = Number((await ds.query(`SELECT userid FROM usermaster ORDER BY userid LIMIT 1`))[0].userid);

    const free = `(mbno BETWEEN 900000001 AND 900016999 OR mbno >= 9000000000) AND NOT EXISTS (SELECT 1 FROM mobile_account a WHERE a.mbno = m.mbno)
      AND NOT EXISTS (SELECT 1 FROM mobile_request r WHERE r.mbno = m.mbno) AND NOT EXISTS (SELECT 1 FROM mobile_audit_log l WHERE l.mbno = m.mbno)`;
    const pick: any[] = [
      ...(await ds.query(`SELECT mbno::text AS mbno FROM member_master m WHERE ${free} AND NOT ${LOANS} ORDER BY m.mbno LIMIT 2`)),
      ...(await ds.query(`SELECT mbno::text AS mbno FROM member_master m WHERE ${free} AND ${LOANS} ORDER BY m.mbno LIMIT 1`)),
    ];
    if (pick.length < 3) throw new Error('three free test members (900000001-900016999 or from 9000000000), one of them with a running loan, are needed');
    for (const { mbno } of pick) {
      who.push({ mbno, token: '' });
      await ds.query(`INSERT INTO mobile_account (mbno, status, mpin_hash, activated_at) VALUES ($1, 'ACTIVE', 'x', now())`, [mbno]);
      const [d] = await ds.query(`INSERT INTO mobile_device (mbno, device_id_hash) VALUES ($1, $2) RETURNING id`, [mbno, sha256('e2e-certificates')]);
      who[who.length - 1].token = await app.get(MemberTokenService).signAccess(mbno, Number(d.id));
    }
  }, 60000);

  beforeEach(() => { on.mockResolvedValue(true); rights.mockReset().mockResolvedValue(null); });
  afterEach(async () => { for (const w of who) await ds.query(`DELETE FROM mobile_request WHERE mbno = $1`, [w.mbno]); });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the audit is written after the answer
    for (const { mbno } of who) for (const t of ['mobile_request', 'mobile_audit_log', 'mobile_device', 'mobile_account']) await ds.query(`DELETE FROM ${t} WHERE mbno = $1`, [mbno]);
    await app?.close();
  });

  it('asked, printed, scanned, given: the member gets exactly the scan; a wrong paper can be taken back', async () => {
    const made = (await ask({ kind: 'balance', purpose: 'other', words: ' my  house ' }).expect(201)).body.data;
    expect(made).toEqual({
      id: expect.any(String), kind: 'balance', purpose: 'other', words: 'my house', status: 'IN_REVIEW', askedAt: expect.any(String), readyAt: null, refusedAt: null, refusedReason: null,
    });
    expect(code(await call('get', `/${made.id}/pdf`))).toEqual([409, 'CERTIFICATE_NOT_READY']);

    const { text } = (await staff('get', `/${made.id}/paper`).expect(200)).body.data;
    expect(text).toContain(`BC-${who[0].mbno}-${made.id}`);
    expect(text).not.toContain('house'); // the member's own words never get on the paper

    expect(code(await staff('post', `/${made.id}/give`, { version: 'a'.repeat(64) }))).toEqual([409, 'SCAN_MISSING']);
    const first = (await upload(made.id, paper('first')).expect(200)).body.data.scan.version;
    expect(code(await call('get', `/${made.id}/pdf`))).toEqual([409, 'CERTIFICATE_NOT_READY']); // uploaded is not given
    await upload(made.id, paper('second')).expect(200);
    expect(code(await staff('post', `/${made.id}/give`, { version: first }))).toEqual([409, 'CERTIFICATE_CHANGED']);
    const given = await finish(made.id, paper('third'));
    expect(given).toMatchObject({ status: 'READY', handledBy: 'E2EStaff', onApp: true });
    expect(code(await upload(made.id, paper('late')))).toEqual([409, 'CERTIFICATE_CHANGED']);

    expect((await call('get', `/${made.id}`).expect(200)).body.data).toEqual({ ...made, status: 'READY', readyAt: expect.any(String) });
    const pdf = await call('get', `/${made.id}/pdf`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(pdf.body.equals(paper('third'))).toBe(true);
    expect(pdf.headers).toMatchObject({ 'content-type': 'application/pdf', 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename="certificate-${made.id}.pdf"` });

    expect((await staff('post', `/${made.id}/take-back`).expect(200)).body.data).toMatchObject({ status: 'IN_REVIEW', scan: null });
    expect(code(await call('get', `/${made.id}/pdf`))).toEqual([409, 'CERTIFICATE_NOT_READY']);
    expect((await call('get', `/${made.id}`)).body.data).toEqual(made);
  });

  it('another member never gets the request or the PDF: 404, the same as for one that does not exist', async () => {
    const { id } = (await ask().expect(201)).body.data;
    await finish(id, paper('mine'));
    for (const x of [id, '999999999999', 'abc', '1%20OR%201=1', '9'.repeat(40)]) {
      for (const r of [await call('get', `/${x}`, 1), await call('get', `/${x}/pdf`, 1)]) expect(code(r)).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
    }
    expect(await list(1)).toEqual([]);
    expect((await ask({ kind: 'balance', purpose: 'bank', mbno: who[1].mbno })).status).toBe(400); // no member number from outside
    for (const url of ['', `/${id}`, `/${id}/pdf`]) await request(app.getHttpServer()).get('/api/v1/mobile/certificates' + url).expect(401);
  });

  it('no-dues: refused while a loan runs, when asked and again when given', async () => {
    expect(code(await ask({ kind: 'noDues', purpose: 'bank' }, key(), 2))).toEqual([409, 'LOANS_RUNNING']);
    await ask({ kind: 'balance', purpose: 'bank' }, key(), 2).expect(201);
    await ask({ kind: 'noDues', purpose: 'bank' }).expect(201);

    // the loan was taken after the request
    const [r] = await ds.query(`INSERT INTO mobile_request (mbno, type) VALUES ($1, 'CERTIFICATE') RETURNING id::text AS id`, [who[2].mbno]);
    await ds.query(`INSERT INTO mobile_certificate (request_id, mbno, kind, purpose) VALUES ($1, $2, 'noDues', 'bank')`, [r.id, who[2].mbno]);
    const { scan, runningLoan } = (await upload(r.id, paper('x')).expect(200)).body.data;
    expect(runningLoan).toBe(true);
    expect(code(await staff('post', `/${r.id}/give`, { version: scan.version }))).toEqual([409, 'LOANS_RUNNING']);

    await staff('post', `/${r.id}/refuse`, { reason: '  ' }).expect(400);
    await staff('post', `/${r.id}/refuse`, { reason: 'Your loan is still running.' }).expect(200);
    expect((await call('get', `/${r.id}`, 2)).body.data).toMatchObject({ status: 'REFUSED', refusedReason: 'Your loan is still running.', refusedAt: expect.any(String), readyAt: null });
    expect(code(await call('get', `/${r.id}/pdf`, 2))).toEqual([409, 'CERTIFICATE_NOT_READY']);
  });

  it('the same key never makes two requests; the daily limit holds, also at the same moment', async () => {
    const wish = { kind: 'balance', purpose: 'visa' };
    const k = key();
    const same = await Promise.all([1, 2, 3, 4].map(() => ask(wish, k)));
    expect(new Set(same.map((r) => `${r.status} ${r.body.data?.id}`)).size).toBe(1);
    expect(same[0].status).toBe(201);
    expect(await list()).toHaveLength(1);
    expect(code(await ask({ kind: 'balance', purpose: 'bank' }, k))).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect((await ask(wish, k, 1).expect(201)).body.data.id).not.toBe(same[0].body.data.id); // keys belong to one member
    expect(code(await call('post', '').send(wish))).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    expect(code(await ask(wish, 'short'))).toEqual([400, 'IDEMPOTENCY_KEY_INVALID']);

    const more = await Promise.all([1, 2, 3, 4].map(() => ask(wish)));
    expect(more.map((r) => r.status).sort()).toEqual([201, 201, 429, 429]);
    expect(more.find((r) => r.status === 429)!.body.code).toBe('CERTIFICATE_DAILY_LIMIT');
    await ask(wish, k).expect(201); // the repeated send still works at the limit
    await ds.query(`UPDATE mobile_request SET created_at = created_at - interval '1 day' WHERE mbno = $1`, [who[0].mbno]);
    await ask(wish).expect(201);

    const one = (await call('get', '?limit=1')).body.data;
    const two = (await call('get', `?limit=1&cursor=${one.nextCursor}`)).body.data;
    expect(Number(one.certificates[0].id)).toBeGreaterThan(Number(two.certificates[0].id));
  });

  it('share certificate: the office starts it once, the member sees it only when it is given', async () => {
    const start = () => staff('post', '/share', { mbno: who[0].mbno }).expect(201);
    const [a, b] = await Promise.all([start(), start()]);
    const id = a.body.data.id;
    expect(b.body.data.id).toBe(id);
    expect(await list()).toEqual([]);
    for (const url of [`/${id}`, `/${id}/pdf`]) expect(code(await call('get', url))).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
    await finish(id, paper('share'));
    expect(await list()).toEqual([{ id, kind: 'share', purpose: null, words: null, status: 'READY', askedAt: null, readyAt: expect.any(String), refusedAt: null, refusedReason: null }]);
    expect(code(await staff('post', '/share', { mbno: '1' }))).toEqual([404, 'MEMBER_NOT_FOUND']);
    await ask({ kind: 'share', purpose: 'bank' }).expect(400);
  });

  it('staff without the right to the window of a certificate can see the list but not touch it', async () => {
    const { id } = (await ask().expect(201)).body.data;
    rights.mockResolvedValue(['MOBILE_CONTROL_CENTER', 'LOAN_NIL_CERTIFICATE']);
    const seen = (await staff('get', '?status=IN_REVIEW&limit=500').expect(200)).body.data;
    expect(seen.may).toEqual({ share: false, balance: false, noDues: true });
    expect(seen.certificates.map((c: any) => c.id)).toContain(id);
    const v = { version: 'a'.repeat(64) };
    for (const r of [await staff('get', `/${id}/paper`), await upload(id, paper('x')), await staff('get', `/${id}/scan`), await staff('post', `/${id}/give`, v), await staff('post', `/${id}/refuse`, { reason: 'x' }),
      await staff('post', `/${id}/take-back`), await staff('post', '/share', { mbno: who[0].mbno })]) expect(code(r)).toEqual([403, 'MENU_RIGHT_REQUIRED']);
    rights.mockResolvedValue(['MEMBER_BALANCE']);
    await staff('get', `/${id}/paper`).expect(200);
  });

  it('switch off: every member route is 404 FEATURE_DISABLED; the audit and the answers hold no words and no staff name', async () => {
    const { id } = (await ask({ kind: 'balance', purpose: 'other', words: 'Secret words' }).expect(201)).body.data;
    await staff('post', `/${id}/refuse`, { reason: 'Secret reason' }).expect(200);
    expect(JSON.stringify(await list())).not.toContain('E2EStaff');
    on.mockResolvedValue(false);
    for (const r of [await call('get', ''), await call('get', `/${id}`), await call('get', `/${id}/pdf`), await ask()]) expect(code(r)).toEqual([404, 'FEATURE_DISABLED']);
    await new Promise((r) => setTimeout(r, 300));
    const audit: any[] = await ds.query(`SELECT * FROM mobile_audit_log WHERE mbno = $1`, [who[0].mbno]);
    const events = audit.map((x) => x.event);
    for (const e of ['CERTIFICATE_ASKED', 'CERTIFICATE_PDF', 'STAFF_CERTIFICATE_PAPER', 'STAFF_CERTIFICATE_SCAN', 'STAFF_CERTIFICATE_GIVEN', 'STAFF_CERTIFICATE_REFUSED', 'STAFF_CERTIFICATE_TAKEN_BACK', 'STAFF_CERTIFICATE_START']) expect(events).toContain(e);
    expect(JSON.stringify(audit)).not.toMatch(/secret|house/i);
  });
});
