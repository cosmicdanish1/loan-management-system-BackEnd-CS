/**
 * Members' questions (COM-04) in-process against the real dev database. Two test members without mobile access get a temporary
 * account; everything made here is deleted again. The switch `requests` is NOT changed in the database: it is played by a spy.
 *   npx jest --config tests/e2e/jest-e2e.json --rootDir . tests/e2e/mobile-questions.e2e-spec.ts --forceExit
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
import { sha256 } from '../../src/modules/mobile/access/mobile-crypto';
import { MobileAuditInterceptor } from '../../src/modules/mobile/audit/mobile-audit.interceptor';
import { MobileAuditService } from '../../src/modules/mobile/audit/mobile-audit.service';
import { MemberJwtGuard } from '../../src/modules/mobile/auth/member-jwt.guard';
import { MemberJwtStrategy } from '../../src/modules/mobile/auth/member-jwt.strategy';
import { resolveMemberSecret } from '../../src/modules/mobile/auth/member-secret';
import { MemberTokenService } from '../../src/modules/mobile/auth/member-token.service';
import { FeatureFlagService } from '../../src/modules/mobile/data/feature-flag.service';
import { MemberEtagInterceptor } from '../../src/modules/mobile/data/response-cache.interceptor';
import { MOBILE_DS } from '../../src/modules/mobile/mobile.constants';
import { MemberQuestionController } from '../../src/modules/mobile/questions/member-question.controller';
import { QuestionService } from '../../src/modules/mobile/questions/question.service';
import { StaffQuestionController } from '../../src/modules/mobile/questions/staff-question.controller';

jest.setTimeout(30000);
process.env.MOBILE_QUESTIONS_PER_DAY = '3';
process.env.MOBILE_QUESTION_MESSAGES_PER_DAY = '6';

describe("Members' questions (e2e)", () => {
  let app: INestApplication;
  let ds: DataSource;
  let on: jest.SpyInstance;
  const who: Array<{ mbno: string; token: string }> = [];
  let keys = 0;
  const key = () => `e2e-question-${Date.now()}-${++keys}`;

  const call = (method: 'get' | 'post', url: string, member = 0) =>
    request(app.getHttpServer())[method]('/api/v1' + url).set('Authorization', `Bearer ${who[member].token}`);
  const post = (url: string, body: object, k = key(), member = 0) => call('post', url, member).set('Idempotency-Key', k).send(body);
  const ask = (text: string, k = key(), member = 0) => post('/mobile/requests', { topic: 'loans', text }, k, member);
  const get = async (url: string, member = 0) => (await call('get', url, member).expect(200)).body.data;
  const staff = (method: 'get' | 'post', url: string, body?: object) => request(app.getHttpServer())[method]('/api/v1/admin/mobile/questions' + url).send(body);
  const wipe = async () => { for (const w of who) await ds.query(`DELETE FROM mobile_request WHERE mbno = $1`, [w.mbno]); };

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
      controllers: [MemberQuestionController, StaffQuestionController],
      providers: [QuestionService, FeatureFlagService, MobileAuditService, MobileAuditInterceptor, MemberEtagInterceptor, MemberJwtStrategy, MemberJwtGuard, MemberTokenService],
    }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use((req: any, _res: any, next: any) => { if (req.originalUrl.includes('/admin/')) req.user = { username: 'E2EStaff' }; next(); });
    app.useGlobalPipes(new ValidationPipe({ exceptionFactory: buildValidationException, whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    ds = app.get<DataSource>(getDataSourceToken(MOBILE_DS));
    on = jest.spyOn(app.get(FeatureFlagService), 'isOn').mockResolvedValue(true);

    const pick: any[] = await ds.query(
      `SELECT mbno::text AS mbno FROM member_master m WHERE mbno BETWEEN 900000001 AND 900016999
          AND NOT EXISTS (SELECT 1 FROM mobile_account a WHERE a.mbno = m.mbno) AND NOT EXISTS (SELECT 1 FROM mobile_request r WHERE r.mbno = m.mbno)
          AND NOT EXISTS (SELECT 1 FROM mobile_audit_log l WHERE l.mbno = m.mbno)
        ORDER BY mbno DESC LIMIT 2`,
    );
    if (pick.length < 2) throw new Error('two test members (900000001-900016999) are needed');
    for (const { mbno } of pick) {
      who.push({ mbno, token: '' });
      await ds.query(`INSERT INTO mobile_account (mbno, status, mpin_hash, activated_at) VALUES ($1, 'ACTIVE', 'x', now())`, [mbno]);
      const [d] = await ds.query(`INSERT INTO mobile_device (mbno, device_id_hash) VALUES ($1, $2) RETURNING id`, [mbno, sha256('e2e-questions')]);
      who[who.length - 1].token = await app.get(MemberTokenService).signAccess(mbno, Number(d.id));
    }
  }, 60000);

  afterEach(async () => { on?.mockResolvedValue(true); if (ds) await wipe(); });

  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the audit is written after the answer
    for (const { mbno } of who) {
      for (const t of ['mobile_request', 'mobile_audit_log', 'mobile_device', 'mobile_account']) await ds.query(`DELETE FROM ${t} WHERE mbno = $1`, [mbno]);
    }
    await app?.close();
  });

  it('goes Sent, Read, Answered, shows the unread mark, and is open again when the member writes more', async () => {
    const made = (await ask(' When does my <b>loan</b> end?\r\nThanks ').expect(201)).body.data;
    expect(made).toMatchObject({ topic: 'loans', status: 'SENT', text: 'When does my <b>loan</b> end?\nThanks', readAt: null, answeredAt: null, unreadAnswer: false });
    expect(made.messages).toEqual([{ id: expect.any(String), from: 'member', text: made.text, sentAt: made.sentAt }]);
    const url = `/mobile/requests/${made.id}`;
    expect(await get(url)).toEqual(made);

    // every GET below follows a change at once: an answer kept for 45 seconds would fail here
    const opened = (await staff('post', `/${made.id}/open`).expect(200)).body.data;
    expect(opened).toMatchObject({ mbno: who[0].mbno, status: 'READ', openedBy: 'E2EStaff' });
    expect(opened.name).toBeTruthy();
    expect(await get(url)).toMatchObject({ status: 'READ', readAt: expect.any(String), answeredAt: null, unreadAnswer: false });

    const answer = { text: 'In September 2029.', lastMessageId: made.messages[0].id };
    expect((await staff('post', `/${made.id}/answer`, answer).expect(200)).body.data).toMatchObject({ status: 'ANSWERED', answeredBy: 'E2EStaff', seenByMember: false });
    const answered = await get(url);
    expect(answered).toMatchObject({ status: 'ANSWERED', answeredAt: expect.any(String), unreadAnswer: true });
    expect(answered.messages[1]).toEqual({ id: expect.any(String), from: 'office', text: 'In September 2029.', sentAt: expect.any(String) });
    expect(JSON.stringify(answered)).not.toContain('E2EStaff'); // the member does not get the name of the staff user

    // reading only as far as the own message leaves the answer new
    expect((await call('post', `${url}/read`).send({ upTo: made.messages[0].id }).expect(200)).body.data.unreadAnswer).toBe(true);
    expect((await call('post', `${url}/read`).expect(200)).body.data).toEqual({ id: made.id, unreadAnswer: false });
    expect((await get('/mobile/requests')).questions[0].unreadAnswer).toBe(false);

    const more = (await post(`${url}/messages`, { text: 'And the last EMI?' }).expect(201)).body.data;
    expect(more).toMatchObject({ status: 'SENT', readAt: null, answeredAt: null, unreadAnswer: false });
    expect(more.messages).toHaveLength(3);

    // staff still have the old screen: nothing goes out
    expect((await staff('post', `/${made.id}/answer`, answer).expect(409)).body.code).toBe('QUESTION_CHANGED');
    expect((await get(url)).status).toBe('SENT');
  });

  it('another member gets 404 everywhere, the same as for a question that does not exist', async () => {
    const { id } = (await ask('Mine').expect(201)).body.data;
    for (const x of [id, '999999999999', 'abc', '1%20OR%201=1', '9'.repeat(40)]) {
      for (const r of [await call('get', `/mobile/requests/${x}`, 1), await post(`/mobile/requests/${x}/messages`, { text: 'x' }, key(), 1), await call('post', `/mobile/requests/${x}/read`, 1)]) {
        expect([r.status, r.body.code]).toEqual([404, 'QUESTION_NOT_FOUND']);
      }
    }
    expect((await get('/mobile/requests', 1)).questions).toEqual([]);
    expect((await get(`/mobile/requests/${id}`)).messages).toHaveLength(1);
    expect((await post('/mobile/requests', { topic: 'loans', text: 'x', mbno: who[1].mbno })).status).toBe(400); // no member number from outside
    await request(app.getHttpServer()).get('/api/v1/mobile/requests').expect(401);
  });

  it('the same Idempotency-Key never makes a second question or message, not even at the same moment', async () => {
    const k = key();
    const made = await Promise.all([1, 2, 3, 4].map(() => ask('Only once', k)));
    expect(new Set(made.map((r) => `${r.status} ${r.body.data?.id}`)).size).toBe(1);
    expect(made[0].status).toBe(201);
    const url = `/mobile/requests/${made[0].body.data.id}/messages`;
    const k2 = key();
    await Promise.all([1, 2, 3].map(() => post(url, { text: 'More' }, k2).expect(201)));
    expect((await ask('Only once', k).expect(201)).body.data.messages).toHaveLength(2);
    expect((await get('/mobile/requests')).questions).toHaveLength(1);

    for (const r of [await ask('Other words', k), await post(url, { text: 'Only once' }, k), await post('/mobile/requests', { topic: 'loans', text: 'More' }, k2)]) {
      expect([r.status, r.body.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    }
    expect((await ask('Only once', k, 1).expect(201)).body.data.id).not.toBe(made[0].body.data.id); // keys belong to one member
    expect((await call('post', '/mobile/requests').send({ topic: 'loans', text: 'x' }).expect(400)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await ask('x', 'short').expect(400)).body.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('limits: length, topic, new questions a day, messages a day; a repeated POST still works at the limit', async () => {
    for (const [body, field, code] of [
      [{ topic: 'loans', text: 'x'.repeat(501) }, 'text', 'FIELD_TOO_LONG'], [{ topic: 'loans', text: '  ' }, 'text', 'FIELD_REQUIRED'], [{ topic: 'fd', text: 'x' }, 'topic', 'FIELD_CHOICE'],
    ] as const) {
      const r = await post('/mobile/requests', body).expect(400);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', errors: [{ field, code }] });
    }
    const made = await Promise.all([1, 2, 3, 4, 5].map((n) => ask(`Question ${n}`, `limit-key-${n}`)));
    expect(made.map((r) => r.status).sort()).toEqual([201, 201, 201, 429, 429]);
    expect(made.find((r) => r.status === 429)!.body.code).toBe('QUESTION_DAILY_LIMIT');
    const first = made.findIndex((r) => r.status === 201);
    await ask(`Question ${first + 1}`, `limit-key-${first + 1}`).expect(201);

    const url = `/mobile/requests/${made[first].body.data.id}/messages`;
    for (let n = 0; n < 3; n++) await post(url, { text: `More ${n}` }).expect(201);
    expect((await post(url, { text: 'Too much' }).expect(429)).body.code).toBe('MESSAGE_DAILY_LIMIT');
    await ask('Another member is not held back', key(), 1).expect(201);

    await ds.query(`UPDATE mobile_request_message SET created_at = created_at - interval '1 day' WHERE request_id IN (SELECT id FROM mobile_request WHERE mbno = $1)`, [who[0].mbno]);
    await ask('The next day').expect(201);
  });

  it('list: newest first, and a page stays right when a new question arrives in between', async () => {
    for (const n of [1, 2]) await ask(`Q${n}`).expect(201);
    const one = await get('/mobile/requests?limit=1');
    expect(one.questions.map((q: any) => q.text)).toEqual(['Q2']);
    await ask('Q3').expect(201);
    const two = await get(`/mobile/requests?limit=1&cursor=${one.nextCursor}`);
    expect(two.questions.map((q: any) => q.text)).toEqual(['Q1']);
    expect(two.nextCursor).toBeNull();
  });

  it('switch off: every member route is 404 FEATURE_DISABLED and nothing is stored', async () => {
    const { id } = (await ask('Before').expect(201)).body.data;
    on.mockResolvedValue(false);
    for (const r of [await call('get', '/mobile/requests'), await call('get', `/mobile/requests/${id}`), await ask('x'), await post(`/mobile/requests/${id}/messages`, { text: 'x' }), await call('post', `/mobile/requests/${id}/read`)]) {
      expect([r.status, r.body.code]).toEqual([404, 'FEATURE_DISABLED']);
    }
    on.mockResolvedValue(true);
    expect((await get(`/mobile/requests/${id}`)).messages).toHaveLength(1);
  });

  it('staff list: counts and filter; two answers at the same moment send only one; the audit holds no words', async () => {
    const before = (await staff('get', '/counts').expect(200)).body.data;
    const a = (await ask('Secret words A').expect(201)).body.data;
    const b = (await ask('Secret words B').expect(201)).body.data;
    await staff('post', `/${b.id}/open`).expect(200);
    const sent = (await staff('get', '?status=SENT&limit=500').expect(200)).body.data;
    expect(sent.counts).toEqual({ sent: before.sent + 1, read: before.read + 1, answered: before.answered, waiting: before.waiting + 2 });
    const ids = (await staff('get', '?status=SENT&limit=500')).body.data.questions.map((q: any) => q.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    const two = await Promise.all([1, 2].map(() => staff('post', `/${b.id}/answer`, { text: 'Answer words', lastMessageId: b.messages[0].id })));
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await get(`/mobile/requests/${b.id}`)).messages).toHaveLength(2);
    await staff('post', '/999999999999/open').expect(404);
    await staff('get', '?status=NEW').expect(400);

    await new Promise((r) => setTimeout(r, 300));
    const audit: any[] = await ds.query(`SELECT * FROM mobile_audit_log WHERE mbno = $1`, [who[0].mbno]);
    const events = audit.map((x) => x.event);
    for (const e of ['QUESTION_SENT', 'STAFF_QUESTION_READ', 'STAFF_QUESTION_ANSWER']) expect(events).toContain(e);
    expect(JSON.stringify(audit)).not.toMatch(/words/i);
  });
});
