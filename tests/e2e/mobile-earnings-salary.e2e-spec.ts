/**
 * "What your money earned" and "From your salary" (ES-1317) in-process against the real dev database. Three members without mobile
 * access get a temporary account, which is deleted again; nothing else is written. The switches are NOT changed: a spy plays them.
 *   npx jest --config tests/e2e/jest-e2e.json --rootDir . tests/e2e/mobile-earnings-salary.e2e-spec.ts --forceExit
 * A failure must not print a real member's figures: compare in the test, expect only true or false.
 */
import { INestApplication } from '@nestjs/common';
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
import { sha256 } from '../../src/modules/mobile/access/mobile-crypto';
import { MobileAuditInterceptor } from '../../src/modules/mobile/audit/mobile-audit.interceptor';
import { MobileAuditService } from '../../src/modules/mobile/audit/mobile-audit.service';
import { MemberJwtGuard } from '../../src/modules/mobile/auth/member-jwt.guard';
import { MemberJwtStrategy } from '../../src/modules/mobile/auth/member-jwt.strategy';
import { resolveMemberSecret } from '../../src/modules/mobile/auth/member-secret';
import { MemberTokenService } from '../../src/modules/mobile/auth/member-token.service';
import { FeatureFlagService } from '../../src/modules/mobile/data/feature-flag.service';
import { MemberDataController } from '../../src/modules/mobile/data/member-data.controller';
import { MemberDataService } from '../../src/modules/mobile/data/member-data.service';
import { MemberDepositService } from '../../src/modules/mobile/data/member-deposit.service';
import { MemberEarningsService } from '../../src/modules/mobile/data/member-earnings.service';
import { MemberSalaryService } from '../../src/modules/mobile/data/member-salary.service';
import { MemberCacheInterceptor } from '../../src/modules/mobile/data/response-cache.interceptor';
import { StatementPdfService } from '../../src/modules/mobile/data/statement-pdf.service';
import { MobileThrottlerGuard } from '../../src/modules/mobile/security/mobile-throttler.guard';
import { MOBILE_DS } from '../../src/modules/mobile/mobile.constants';

jest.setTimeout(30000);
const FORBIDDEN_KEY = /aadh?a?a?r|_?pay$|gross|salary|signature|password|narration|voucher|user_?name|office|mbno|member/i;
const keysOf = (v: any): string[] => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...keysOf(x)]) : []);

describe('Earnings and salary deductions (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let on: jest.SpyInstance;
  /** 0 and 1 have earnings and deductions, 2 has nothing */
  const who: Array<{ mbno: string; token: string }> = [];
  const get = (url: string, member = 0) => request(app.getHttpServer()).get('/api/v1/mobile' + url).set('Authorization', `Bearer ${who[member].token}`);
  const data = async (url: string, member = 0) => (await get(url, member).expect(200)).body.data;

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
      controllers: [MemberDataController],
      providers: [
        MemberEarningsService, MemberSalaryService, FeatureFlagService, MobileAuditService, MobileAuditInterceptor, MemberCacheInterceptor, MemberJwtStrategy, MemberJwtGuard, MemberTokenService,
        ...[MemberDataService, MemberDepositService, StatementPdfService].map((provide) => ({ provide, useValue: {} })),
      ],
    }).overrideGuard(MobileThrottlerGuard).useValue({ canActivate: () => true }).compile();
    jest.spyOn(MemberEarningsService.prototype, 'onModuleInit').mockResolvedValue(undefined); // the switches are added by the server, not by a test
    app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();
    ds = app.get<DataSource>(getDataSourceToken(MOBILE_DS));
    on = jest.spyOn(app.get(FeatureFlagService), 'isOn').mockResolvedValue(true);

    const free = `NOT EXISTS (SELECT 1 FROM mobile_account a WHERE a.mbno = m.mbno) AND NOT EXISTS (SELECT 1 FROM mobile_audit_log l WHERE l.mbno = m.mbno)`;
    const pick: any[] = [
      ...(await ds.query(`SELECT m.mbno::text AS mbno FROM demand_master m WHERE m.demand_for_month = EXTRACT(month FROM now() - interval '3 months')
          AND m.demand_for_year = EXTRACT(year FROM now() - interval '3 months') AND ${free}
          AND EXISTS (SELECT 1 FROM ledger l WHERE l.mbno = m.mbno AND l.code = 'E1026' AND l.trans_date >= now() - interval '3 years') ORDER BY m.mbno LIMIT 2`)),
      ...(await ds.query(`SELECT m.mbno::text AS mbno FROM member_master m WHERE (m.mbno BETWEEN 900000001 AND 900016999 OR m.mbno >= 9000000000) AND ${free}
          AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.mbno = m.mbno AND l.code IN ('E1026', 'L1024')) AND NOT EXISTS (SELECT 1 FROM demand_master d WHERE d.mbno = m.mbno) ORDER BY m.mbno LIMIT 1`)),
    ];
    if (pick.length < 3) throw new Error('two members with interest and deductions, and one test member with neither, are needed');
    for (const { mbno } of pick) {
      who.push({ mbno, token: '' });
      await ds.query(`INSERT INTO mobile_account (mbno, status, mpin_hash, activated_at) VALUES ($1, 'ACTIVE', 'x', now())`, [mbno]);
      const [d] = await ds.query(`INSERT INTO mobile_device (mbno, device_id_hash) VALUES ($1, $2) RETURNING id`, [mbno, sha256('e2e-earnings-' + mbno)]);
      who[who.length - 1].token = await app.get(MemberTokenService).signAccess(mbno, Number(d.id));
    }
  }, 60000);

  beforeEach(() => { on.mockResolvedValue(true); });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the audit is written after the answer
    for (const { mbno } of who) for (const t of ['mobile_audit_log', 'mobile_device', 'mobile_account']) await ds.query(`DELETE FROM ${t} WHERE mbno = $1`, [mbno]);
    await app?.close();
  });

  it.each(['/earnings', '/salary-deductions'])('%s: only with a member token, and "not found" while switched off', async (url) => {
    await request(app.getHttpServer()).get('/api/v1/mobile' + url).expect(401);
    on.mockResolvedValue(false);
    const r = await get(url, 2);
    expect([r.status, r.body.code]).toEqual([404, 'FEATURE_DISABLED']);
  });

  it('a member with neither gets empty lists', async () => {
    expect(await data('/earnings', 2)).toEqual({ asOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), dividend: [], interest: [] });
    expect(await data('/salary-deductions', 2)).toEqual({ asOf: expect.any(String), months: [] });
  });

  it('each member gets exactly the own deductions, also when another member number is added to the address', async () => {
    const seen: string[] = [];
    for (const i of [0, 1]) {
      const { months } = await data(`/salary-deductions?mbno=${who[1 - i].mbno}`, i);
      const rows: any[] = await ds.query(`SELECT demand_for_year * 100 + demand_for_month AS k, totaldemand::text AS t FROM demand_master WHERE mbno = $1`, [who[i].mbno]);
      const own = new Map(rows.map((r) => [Number(r.k), Number(r.t).toFixed(2)]));
      expect(months.length > 0 && months.length <= 12).toBe(true);
      expect(months.every((m: any) => own.get(Number(m.month.slice(0, 4) + m.month.slice(5, 7))) === m.asked)).toBe(true);
      expect(months.every((m: any) => Math.abs(m.parts.reduce((s: number, p: any) => s + Number(p.amount), 0) - Number(m.asked)) < 0.005)).toBe(true);
      const cases: string[] = months.flatMap((m: any) => m.parts.map((p: any) => p.caseNo).filter(Boolean));
      const mine: any[] = await ds.query(`SELECT loancaseno::text AS c FROM loan_master WHERE mbno = $1 UNION SELECT loancaseno::text FROM loan_repayment_ledger WHERE mbno = $1`, [who[i].mbno]);
      expect(cases.every((c) => mine.some((x) => x.c === c))).toBe(true);
      seen.push(JSON.stringify(months));
    }
    expect(seen[0] === seen[1]).toBe(false);
  });

  it('each member gets exactly the own interest and dividend', async () => {
    for (const i of [0, 1]) {
      const e = await data(`/earnings?mbno=${who[1 - i].mbno}`, i);
      expect(e.interest.length > 0).toBe(true);
      for (const [list, head] of [[e.interest, 'E1026'], [e.dividend, 'L1024']] as const) {
        const days: any[] = await ds.query(`SELECT DISTINCT to_char(trans_date, 'YYYY-MM-DD') AS d FROM ledger WHERE mbno = $1 AND code = $2`, [who[i].mbno, head]);
        expect(list.every((x: any) => /^\d+\.\d{2}$/.test(x.amount) && Number(x.amount) > 0 && days.some((d) => d.d === x.date))).toBe(true);
      }
    }
  });

  it('nothing private is in the answers', async () => {
    const keys = [...new Set([...keysOf(await data('/earnings')), ...keysOf(await data('/salary-deductions'))])];
    expect(keys.filter((k) => FORBIDDEN_KEY.test(k))).toEqual([]);
  });

  it('unchanged answers cost nothing: ETag and 304, and never the answer of another member', async () => {
    for (const url of ['/earnings', '/salary-deductions']) {
      const tag = (await get(url).expect(200)).headers.etag;
      expect(tag).toBeTruthy();
      await get(url).set('If-None-Match', tag).expect(304);
      await get(url, 2).set('If-None-Match', tag).expect(200);
    }
  });
});
