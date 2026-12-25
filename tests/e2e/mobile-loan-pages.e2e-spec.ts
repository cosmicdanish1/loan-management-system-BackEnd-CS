/**
 * Insurance, surety, early closure, borrow and loan papers in-process against the real dev database, compared with the desktop's own
 * controller and report. Some members without mobile access get a temporary account, which is deleted again; nothing else is
 * written. The switches are NOT changed: a spy plays them.
 *   npx jest --config tests/e2e/jest-e2e.json --rootDir . tests/e2e/mobile-loan-pages.e2e-spec.ts --forceExit
 * A failure must not print a real member's figures: compare in the test, expect only counts, true or false.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken } from '@nestjs/typeorm';
import { writeFileSync } from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { LoggingModule } from '../../src/common/logging/logging.module';
import { AlertsModule } from '../../src/modules/alerts/alerts.module';
import { LoanV2Controller } from '../../src/modules/loan/loan-v2.controller';
import { sha256 } from '../../src/modules/mobile/access/mobile-crypto';
import { MemberTokenService } from '../../src/modules/mobile/auth/member-token.service';
import { FeatureFlagService } from '../../src/modules/mobile/data/feature-flag.service';
import { MOBILE_DS } from '../../src/modules/mobile/mobile.constants';
import { MobileModule } from '../../src/modules/mobile/mobile.module';
import { MobileThrottlerGuard } from '../../src/modules/mobile/security/mobile-throttler.guard';
import { ReportHeadOrderModule } from '../../src/modules/report-head-order/report-head-order.module';
import { LoanReportsService } from '../../src/modules/report/services-v2/loan-reports.service';
import { SharedModule } from '../../src/modules/shared/shared.module';

jest.setTimeout(60000);
const FORBIDDEN_KEY = /aadh?a?a?r|_?pay$|gross|salary|signature|password|narration|voucher|user_?name|office|mbno|member|phone|address/i;
const keysOf = (v: any): string[] => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...keysOf(x)]) : []);
const FREE = `NOT EXISTS (SELECT 1 FROM mobile_account a WHERE a.mbno = m.mbno) AND NOT EXISTS (SELECT 1 FROM mobile_audit_log l WHERE l.mbno = m.mbno)`;

describe('Insurance and loan pages (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let main: DataSource;
  let on: jest.SpyInstance;
  const who: Record<'surety' | 'borrower' | 'papers' | 'nothing', string[]> = { surety: [], borrower: [], papers: [], nothing: [] };
  const tokens = new Map<string, string>();
  const seen: unknown[] = [];

  const get = (url: string, mbno: string) => request(app.getHttpServer()).get('/api/v1/mobile' + url).set('Authorization', `Bearer ${tokens.get(mbno)}`);
  const data = async (url: string, mbno: string) => {
    const r = await get(url, mbno);
    if (r.status !== 200) return { failed: `${r.status} ${r.body?.code}` } as any;
    seen.push(r.body);
    return r.body.data ?? r.body;
  };
  const clean = async (members: Iterable<string>) => {
    for (const mbno of members) for (const t of ['mobile_audit_log', 'mobile_device', 'mobile_account']) await ds.query(`DELETE FROM ${t} WHERE mbno = $1`, [mbno]);
  };
  const loansOf = async (mbno: string): Promise<any[]> =>
    ds.query(`SELECT loancaseno::text AS c, loantype AS t FROM loan_master WHERE mbno = $1::numeric AND loantype IN ('RLN', 'ALN', 'ELN') AND balance > 0 AND consolidated_into_loancaseno IS NULL`, [mbno]);

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: path.join(__dirname, '..', '..', '.env') }),
        LoggingModule, SharedModule, ReportHeadOrderModule, AlertsModule, MobileModule,
        TypeOrmModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (c: ConfigService) => ({
            type: 'postgres' as const, host: c.get<string>('DB_HOST', 'localhost'), port: Number(c.get('DB_PORT', 5432)),
            username: c.get<string>('DB_USERNAME'), password: c.get<string>('DB_PASSWORD'), database: c.get<string>('DB_DATABASE'),
            entities: [path.join(__dirname, '..', '..', 'src').split(path.sep).join('/') + '/**/*.entity.ts'], synchronize: false,
          }),
        }),
      ],
    }).overrideGuard(MobileThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    ds = app.get<DataSource>(getDataSourceToken(MOBILE_DS as any));
    main = app.get(DataSource);
    on = jest.spyOn(app.get(FeatureFlagService), 'isOn').mockResolvedValue(true);

    // accounts of an earlier run that was stopped half way (only this test makes this device mark)
    const left: any[] = await ds.query(`SELECT mbno::text AS mbno, device_id_hash AS h FROM mobile_device WHERE mbno IN (SELECT mbno FROM mobile_account WHERE mpin_hash = 'x')`);
    await clean(left.filter((d) => d.h === sha256('e2e-loan-pages-' + d.mbno)).map((d) => d.mbno));

    const list = async (sql: string) => (await ds.query(sql)).map((r: any) => String(r.mbno));
    who.surety = await list(`SELECT m.mbno FROM member_master m JOIN loan_pending lp ON m.mbno IN (lp.g1mbno, lp.g2mbno) AND lp.mbno <> m.mbno
        JOIN loan_master lm ON lm.loancaseno = lp.loancaseno AND lm.mbno = lp.mbno AND lm.loantype = lp.loantype AND lm.balance > 0 AND lm.consolidated_into_loancaseno IS NULL
        WHERE ${FREE} GROUP BY m.mbno ORDER BY count(DISTINCT (lp.mbno, lp.loancaseno, lp.loantype)) DESC, m.mbno LIMIT 4`);
    // real members with 1 to 3 running loans, spread over the whole member list, plus test members
    who.borrower = [
      ...(await list(`SELECT mbno FROM (SELECT m.mbno, row_number() OVER (ORDER BY m.mbno) AS n, count(*) OVER () AS total FROM member_master m
        WHERE m.isactive = 'Y' AND m.mbno < 900000000 AND ${FREE} AND EXISTS (SELECT 1 FROM loan_master l WHERE l.mbno = m.mbno AND l.balance > 0)) x WHERE n % GREATEST(1, total / 8) = 1 LIMIT 8`)),
      ...(await list(`SELECT m.mbno FROM member_master m WHERE m.mbno BETWEEN 990042000 AND 990049999 AND ${FREE} AND EXISTS (SELECT 1 FROM loan_master l WHERE l.mbno = m.mbno AND l.balance > 0) ORDER BY m.mbno DESC LIMIT 4`)),
    ];
    who.papers = await list(`SELECT DISTINCT m.mbno FROM member_master m JOIN loan_reagreement_documents d ON d.mbno = m.mbno AND d.voided_at IS NULL
        JOIN loan_reagreements r ON r.id = d.reagreement_id AND r.status = 'PASSED' JOIN loan_master l ON l.mbno = m.mbno AND l.loancaseno = d.new_loancaseno AND l.loantype = r.loantype WHERE ${FREE} LIMIT 1`);
    who.nothing = await list(`SELECT m.mbno FROM member_master m WHERE (m.mbno BETWEEN 900000001 AND 900016999 OR m.mbno >= 9000000000) AND ${FREE}
        AND NOT EXISTS (SELECT 1 FROM loan_master l WHERE l.mbno = m.mbno) AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.mbno = m.mbno)
        AND NOT EXISTS (SELECT 1 FROM loan_pending p WHERE m.mbno IN (p.mbno, p.g1mbno, p.g2mbno)) ORDER BY m.mbno LIMIT 1`);
    if (who.surety.length < 2 || who.borrower.length < 6 || !who.nothing.length) throw new Error('the dev database lacks the members this test needs');
    for (const mbno of new Set(Object.values(who).flat())) {
      tokens.set(mbno, '');
      await ds.query(`INSERT INTO mobile_account (mbno, status, mpin_hash, activated_at) VALUES ($1, 'ACTIVE', 'x', now())`, [mbno]);
      const [d] = await ds.query(`INSERT INTO mobile_device (mbno, device_id_hash) VALUES ($1, $2) RETURNING id`, [mbno, sha256('e2e-loan-pages-' + mbno)]);
      tokens.set(mbno, await app.get(MemberTokenService).signAccess(mbno, Number(d.id)));
    }
  }, 120000);

  beforeEach(() => { on?.mockResolvedValue(true); });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the audit is written after the answer
    await clean(tokens.keys());
    for (const d of [ds, main]) { try { await d.destroy(); } catch { /* already closed */ } }
    try { await app.close(); } catch { /* shutdown hook */ }
  });

  it.each(['/insurance', '/loans/surety', '/loans/eligibility', '/loans/RLN/1/closure-quote', '/loans/RLN/1/papers', '/loans/RLN/1/papers/1/pdf'])('%s: only with a member token, "not found" while switched off', async (url) => {
    await request(app.getHttpServer()).get('/api/v1/mobile' + url).expect(401);
    on.mockResolvedValue(false);
    const r = await get(url, who.nothing[0]);
    expect([r.status, r.body.code]).toEqual([404, 'FEATURE_DISABLED']);
  });

  it('a member with nothing', async () => {
    const [m] = who.nothing;
    expect(await data('/insurance', m)).toMatchObject({ status: 'NONE', premiums: [] });
    expect((await data('/loans/surety', m)).loans).toEqual([]);
    expect((await data('/loans/eligibility', m)).loans).toHaveLength(3);
  });

  it('surety: the same running loans as the desktop Surety Register, and only the allowed fields', async () => {
    const register = Object.assign(Object.create(LoanReportsService.prototype), { dataSource: main }) as LoanReportsService;
    let total = 0;
    for (const m of who.surety) {
      const { loans } = await data(`/loans/surety?mbno=${who.borrower[0]}`, m);
      const out: any = await register.getSuretyRegister({ memberNo: m });
      const rows: any[] = out.filter((r: any) => r.loanStatus === 'Running' && String(r.mbno) !== m);
      const plain = (a: string[]) => JSON.stringify(a.sort());
      expect(loans.length === rows.length).toBe(true);
      expect(plain(loans.map((l: any) => l.loanType)) === plain(rows.map((r) => String(r.loanType).trim()))).toBe(true);
      expect(loans.every((l: any) => rows.some((r) => String(r.memberName).toUpperCase().endsWith(l.borrowerName.toUpperCase())))).toBe(true);
      expect(loans.every((l: any) => Object.keys(l).sort().join() === 'borrowerName,loanType,loanTypeName,onTime')).toBe(true);
      total += loans.length;
    }
    expect(total).toBeGreaterThan(3);
  });

  it('early closure: every figure equals the desktop quote, or both refuse', async () => {
    const desktop = app.get(LoanV2Controller, { strict: false });
    let same = 0;
    let refused = 0;
    let late = 0;
    for (const m of who.borrower) for (const l of await loansOf(m)) {
      const r = await data(`/loans/${l.t}/${l.c}/closure-quote`, m);
      const d: any = await desktop.calculateEarlyClosure(l.c, { mbno: m, loantype: l.t, applyRdShare: false }).catch(() => null);
      if (r.failed) { expect(r.failed).toMatch(/^409 (CLOSURE_ASK_OFFICE|LOAN_ENTRY_WAITING)$/); refused++; continue; }
      expect(d !== null && Number(r.total) === d.finalClosureAmount && Number(r.principal) === d.outstandingPrincipal && Number(r.interest) === d.closureInterest && Number(r.penalty) === d.penalInterest).toBe(true);
      expect(Math.abs(Number(r.principal) + Number(r.interest) + Number(r.penalty) - Number(r.total)) < 0.005).toBe(true);
      same++;
      if (Number(r.penalty) > 0) late++;
    }
    console.log(`closure quotes: ${same} equal, ${late} of them with a penalty, ${refused} refused`);
    expect(same).toBeGreaterThan(5);
  });

  it('borrow: the desktop accepts the amount with the same payout, and refuses one rupee more', async () => {
    const desktop = app.get(LoanV2Controller, { strict: false });
    let checked = 0;
    for (const m of who.borrower) for (const l of (await data('/loans/eligibility', m)).loans) {
      if (l.status !== 'POSSIBLE') { expect(l.amount).toBeNull(); continue; }
      const yes: any = await desktop.getLoanEligibility(m, l.amount, l.loanType);
      const no: any = await desktop.getLoanEligibility(m, String(Number(l.amount) + 1), l.loanType);
      expect(yes.isEligible && !no.isEligible && Math.abs(yes.netDisbursement - Number(l.youReceive)) < 0.006).toBe(true);
      expect(Math.abs(Number(l.amount) - Number(l.keptForRd) - Number(l.keptForShares) - Number(l.youReceive)) < 0.02 || Number(l.youReceive) === 0).toBe(true);
      checked++;
    }
    console.log(`amounts checked with the desktop: ${checked}`);
    expect(checked).toBeGreaterThan(8);
  });

  it('insurance: each premium is the credit in the own ledger', async () => {
    let n = 0;
    for (const m of who.borrower) {
      const r = await data(`/insurance?mbno=${who.surety[0]}`, m);
      const own: any[] = await ds.query(`SELECT to_char(trans_date, 'YYYY-MM-DD') AS d, trans_amt::numeric(14,2)::text AS a FROM ledger WHERE mbno = $1::numeric AND code = 'L1003' AND trans_type = 'CR'`, [m]);
      expect(r.premiums.every((p: any) => own.some((o) => o.d === p.paidOn && o.a === p.amount))).toBe(true);
      expect((r.status === 'NONE') === (r.premiums.length === 0)).toBe(true);
      n += r.premiums.length;
    }
    expect(n).toBeGreaterThan(5);
  });

  it("another member's loan is not found: no quote, no list, no paper", async () => {
    const [me, other] = who.borrower;
    const [l] = await loansOf(other);
    const mine = await loansOf(me);
    expect(mine.some((x) => x.c === l.c && x.t === l.t)).toBe(false);
    for (const end of ['closure-quote', 'papers', 'papers/1/pdf']) {
      const r = await get(`/loans/${l.t}/${l.c}/${end}?mbno=${other}`, me);
      expect([r.status, r.body.code]).toEqual([404, 'LOAN_NOT_FOUND']);
    }
    expect((await get(`/loans/${l.t}/${l.c}/closure-quote?on=2026-13-45`, other)).status).toBe(400);
    expect((await get(`/loans/${l.t}/${l.c}/closure-quote?on=2099-01-01`, other)).status).not.toBe(200);
  });

  it('loan papers: list and member copy; other members cannot open it by its number', async () => {
    if (!who.papers.length) return console.warn('no saved new agreement of a free member: skipped');
    const [m] = who.papers;
    let found: { url: string; id: string } | null = null;
    const loans: any[] = await ds.query(`SELECT loancaseno::text AS c, loantype AS t FROM loan_master WHERE mbno = $1::numeric`, [m]);
    for (const l of loans) for (const p of (await data(`/loans/${l.t}/${l.c}/papers`, m)).papers) found = { url: `/loans/${l.t}/${l.c}/papers`, id: p.id };
    expect(found !== null).toBe(true);
    const r = await get(`${found!.url}/${found!.id}/pdf`, m).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
    expect([r.status, r.headers['content-type'], r.headers['cache-control'], (r.body as Buffer).subarray(0, 5).toString()]).toEqual([200, 'application/pdf', 'private, no-store', '%PDF-']);
    expect((r.body as Buffer).includes('/Subtype /Image')).toBe(false); // no signature picture
    const other = who.borrower[0];
    const [own] = await loansOf(other);
    expect((await get(`${found!.url}/${found!.id}/pdf`, other)).body.code).toBe('LOAN_NOT_FOUND');
    expect((await get(`/loans/${own.t}/${own.c}/papers/${found!.id}/pdf`, other)).body.code).toBe('PAPER_NOT_FOUND');
    if (process.env.PAPER_OUT) writeFileSync(process.env.PAPER_OUT, r.body as Buffer); // a test member's paper, to look at
  });

  it('no answer has a private key or a member number', () => {
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.flatMap((b: any) => keysOf(b.data ?? b)).filter((k) => FORBIDDEN_KEY.test(k))).toEqual([]);
    const text = JSON.stringify(seen);
    expect([...tokens.keys()].some((m) => m.length > 5 && text.includes(`"${m}"`))).toBe(false);
  });
});
