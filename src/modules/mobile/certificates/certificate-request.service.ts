import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthService } from '../../auth/auth.service';
import { MemberBalanceService } from '../../member/services-v2/member-balance.service';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { MobileAuditService } from '../audit/mobile-audit.service';
import { FeatureFlagService } from '../data/feature-flag.service';
import { MOBILE_DS, MOBILE_OFFICE_TZ } from '../mobile.constants';
import { decodeBefore, encodeBefore } from '../questions/question.types';
import {
  AskedKind, balanceCertificateText, CertificateKind, CertificateStatus, CERTIFICATE_KINDS, KIND_CERTIFICATE, Purpose, scanToPdf, sha256, toStatus, toStored, WINDOW_RIGHTS,
} from './certificate.types';

type Db = Pick<EntityManager, 'query'>;
export interface StaffUser { id: number; name: string }

/** Same definition as database/migrations/add-mobile-certificates.sql. Only adds what is missing. */
const TABLE = `CREATE TABLE IF NOT EXISTS mobile_certificate (
  request_id bigint PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE, mbno numeric(18,0) NOT NULL, request_key varchar(100),
  kind varchar(10) NOT NULL, purpose varchar(10), words varchar(60), reason varchar(300),
  pdf bytea, pdf_sha256 char(64), uploaded_by varchar(100), uploaded_at timestamptz, UNIQUE (mbno, request_key))`;

// r = mobile_request, c = mobile_certificate. The PDF itself is only read by the two routes that send it.
const COLUMNS = `r.id::text AS id, r.mbno::text AS mbno, r.status, r.created_at, r.handled_by, r.handled_at,
  c.kind, c.purpose, c.words, c.reason, c.pdf_sha256, c.uploaded_by, c.uploaded_at`;
const FROM = `FROM mobile_request r JOIN mobile_certificate c ON c.request_id = r.id`;
/** A share certificate the office is still working on is not the member's business yet. */
const SHOWN_TO_MEMBER = `(c.kind <> 'share' OR r.status = 'DONE')`;
/** The rule of the desktop Loan Nil Certificate (LoanReportsService.getLoanNilCertificate): a loan runs while its balance is above zero. */
const RUNNING_LOAN = `EXISTS (SELECT 1 FROM loan_master l WHERE l.mbno = r.mbno AND CAST(l.balance AS numeric) > 0)`;
const NAME = `COALESCE(NULLIF(trim(mm.full_name), ''), trim(concat_ws(' ', mm.f_name, mm.m_name, mm.l_name)))`;
const STAFF_SELECT = `SELECT ${COLUMNS}, ${NAME} AS name, (c.kind = 'noDues' AND r.status = 'NEW' AND ${RUNNING_LOAN}) AS running,
  EXISTS (SELECT 1 FROM mobile_account a WHERE a.mbno = r.mbno AND a.status = 'ACTIVE') AS on_app ${FROM} LEFT JOIN member_master mm ON mm.mbno = r.mbno`;

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);
const notFound = () => new NotFoundException({ statusCode: 404, code: 'CERTIFICATE_NOT_FOUND', message: 'This certificate was not found' });
const loansRunning = (message: string) => new ConflictException({ statusCode: 409, code: 'LOANS_RUNNING', message });
const conflict = (code: string, message: string) => new ConflictException({ statusCode: 409, code, message });

const memberView = (r: any) => {
  const status = toStatus(r.status);
  return {
    id: r.id as string,
    kind: r.kind as CertificateKind,
    purpose: r.purpose as Purpose | null,
    words: r.words as string | null,
    status,
    askedAt: r.kind === 'share' ? null : iso(r.created_at),
    readyAt: status === 'READY' ? iso(r.handled_at) : null,
    refusedAt: status === 'REFUSED' ? iso(r.handled_at) : null,
    refusedReason: status === 'REFUSED' ? (r.reason as string | null) : null,
  };
};

const staffView = (r: any) => ({
  ...memberView(r),
  mbno: r.mbno as string,
  name: (r.name as string) || '',
  startedAt: iso(r.created_at),
  handledBy: r.handled_by as string | null,
  scan: r.pdf_sha256 ? { version: r.pdf_sha256 as string, by: r.uploaded_by as string | null, at: iso(r.uploaded_at) } : null,
  runningLoan: !!r.running,
  onApp: !!r.on_app,
});

/**
 * DOC-03 / DOC-04: a member asks for a balance or no-dues certificate; staff print it, sign and stamp it, scan it and give the scan to
 * the member. A share certificate goes the same way, but the office starts it. Never put the words of the member, the reason, a name
 * or an amount in a log line or the audit trail: only ids, the kind and the hash of the scan.
 */
@Injectable()
export class CertificateRequestService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CertificateRequestService.name);
  private readonly perDay: number;

  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly flags: FeatureFlagService,
    private readonly audit: MobileAuditService,
    private readonly balances: MemberBalanceService,
    private readonly auth: AuthService,
    config: ConfigService,
  ) {
    this.perDay = Math.max(1, Number(config.get('MOBILE_CERTIFICATES_PER_DAY', 3)) || 3);
  }

  /** After every onModuleInit, so mobile_request is there on a new database too. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.ds.query(TABLE);
    } catch (e) {
      this.logger.error(`The table for members' certificates could not be made: ${(e as Error).message}`);
    }
  }

  // ───────────── member ─────────────

  async list(mbno: string, cursor?: string, limit = 20) {
    await this.flags.assertOn('certificates');
    const size = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
    const rows: any[] = await this.ds.query(
      `SELECT ${COLUMNS} ${FROM} WHERE r.mbno = $1 AND r.type = $2 AND ${SHOWN_TO_MEMBER} AND ($3::bigint IS NULL OR r.id < $3::bigint) ORDER BY r.id DESC LIMIT $4`,
      [mbno, KIND_CERTIFICATE, decodeBefore(cursor), size + 1],
    );
    const shown = rows.slice(0, size);
    return { certificates: shown.map(memberView), nextCursor: rows.length > size ? encodeBefore(shown[shown.length - 1].id) : null };
  }

  async one(mbno: string, id: string) {
    await this.flags.assertOn('certificates');
    return memberView(await this.own(this.ds, mbno, id));
  }

  async pdf(mbno: string, id: string): Promise<{ pdf: Buffer; fileName: string }> {
    await this.flags.assertOn('certificates');
    const r = await this.own(this.ds, mbno, id, ', c.pdf');
    if (r.status !== 'DONE' || !r.pdf) throw conflict('CERTIFICATE_NOT_READY', 'This certificate is not ready yet');
    return { pdf: r.pdf, fileName: `certificate-${id}.pdf` };
  }

  async ask(mbno: string, wish: { kind: AskedKind; purpose: Purpose; words?: string }, key: string | undefined) {
    await this.flags.assertOn('certificates');
    if (!key) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'The Idempotency-Key header is required' });
    if (!/^[\w.:-]{8,100}$/.test(key)) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_INVALID', message: 'The Idempotency-Key header must be 8 to 100 letters, digits or - _ . :' });
    const words = wish.purpose === 'other' ? wish.words! : null;
    return this.ds.transaction(async (db) => {
      // one request of a member at a time, so neither a repeated send nor the daily limit can slip through between two calls
      await this.lockMember(db, mbno);
      const [sent] = await db.query(`SELECT ${COLUMNS} ${FROM} WHERE c.mbno = $1 AND c.request_key = $2`, [mbno, key]);
      if (sent) {
        if (sent.kind !== wish.kind || sent.purpose !== wish.purpose || sent.words !== words) {
          throw new UnprocessableEntityException({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used for another certificate' });
        }
        return memberView(sent);
      }
      if (wish.kind === 'noDues') {
        const [loan] = await db.query(`SELECT 1 FROM loan_master WHERE mbno = $1 AND CAST(balance AS numeric) > 0 LIMIT 1`, [mbno]);
        if (loan) throw loansRunning('A no-dues certificate is only possible when no loan is running.');
      }
      const [today] = await db.query(
        `SELECT count(*)::int AS n FROM mobile_request r JOIN mobile_certificate c ON c.request_id = r.id
          WHERE r.mbno = $1 AND c.kind <> 'share' AND r.created_at >= date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2`,
        [mbno, MOBILE_OFFICE_TZ],
      );
      if (today.n >= this.perDay) {
        throw new HttpException({ statusCode: 429, code: 'CERTIFICATE_DAILY_LIMIT', message: `You can ask for ${this.perDay} certificates a day. Please try again tomorrow or visit the office.` }, 429);
      }
      const id = await this.insert(db, mbno, wish.kind, wish.purpose, words, key);
      return memberView(await this.own(db, mbno, id));
    });
  }

  /** Somebody else's certificate is "not found", exactly like one that does not exist. */
  private async own(db: Db, mbno: string, id: string, more = ''): Promise<any> {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    const [r] = await db.query(`SELECT ${COLUMNS}${more} ${FROM} WHERE r.id = $1 AND r.mbno = $2 AND r.type = $3 AND ${SHOWN_TO_MEMBER}`, [id, mbno, KIND_CERTIFICATE]);
    if (!r) throw notFound();
    return r;
  }

  private lockMember(db: Db, mbno: string) {
    return db.query(`SELECT pg_advisory_xact_lock(hashtext('mobile_certificate'), hashtext($1))`, [mbno]);
  }

  private async insert(db: Db, mbno: string, kind: CertificateKind, purpose: Purpose | null, words: string | null, key: string | null): Promise<string> {
    const [r] = await db.query(`INSERT INTO mobile_request (mbno, type) VALUES ($1, $2) RETURNING id::text AS id`, [mbno, KIND_CERTIFICATE]);
    await db.query(`INSERT INTO mobile_certificate (request_id, mbno, request_key, kind, purpose, words) VALUES ($1, $2, $3, $4, $5, $6)`, [r.id, mbno, key, kind, purpose, words]);
    return r.id;
  }

  // ───────────── staff ─────────────

  async counts() {
    const [n] = await this.ds.query(
      `SELECT count(*) FILTER (WHERE status = 'NEW')::int AS "inReview", count(*) FILTER (WHERE status = 'DONE')::int AS ready,
              count(*) FILTER (WHERE status = 'REJECTED')::int AS refused FROM mobile_request WHERE type = $1`,
      [KIND_CERTIFICATE],
    );
    return n as { inReview: number; ready: number; refused: number };
  }

  /** What waits comes first, longest waiting on top; the rest follows, newest first. `may` = the kinds this staff user can handle. */
  async staffList(user: StaffUser, status: CertificateStatus | undefined, limit = 50) {
    const size = Math.min(Math.max(Math.trunc(limit) || 50, 1), 500);
    const [counts, may, rows] = await Promise.all([
      this.counts(),
      this.mayHandle(user),
      this.ds.query(
        `${STAFF_SELECT} WHERE r.type = $1 AND ($2::text IS NULL OR r.status = $2)
          ORDER BY (r.status <> 'NEW'), CASE WHEN r.status = 'NEW' THEN r.created_at END, r.handled_at DESC, r.id LIMIT $3`,
        [KIND_CERTIFICATE, status ? toStored[status] : null, size + 1],
      ) as Promise<any[]>,
    ]);
    return { counts, may, certificates: rows.slice(0, size).map(staffView), more: rows.length > size };
  }

  /** The office starts a share certificate. One that is still open for this member is given back instead of a second one. */
  async startShare(user: StaffUser, mbno: string) {
    await this.assertMay(user, 'share');
    const { id, fresh } = await this.ds.transaction(async (db) => {
      await this.lockMember(db, mbno);
      const [m] = await db.query(`SELECT 1 FROM member_master WHERE mbno = $1`, [mbno]);
      if (!m) throw new NotFoundException({ statusCode: 404, code: 'MEMBER_NOT_FOUND', message: 'There is no member with this number.' });
      const [open] = await db.query(`SELECT r.id::text AS id ${FROM} WHERE r.mbno = $1 AND c.kind = 'share' AND r.status = 'NEW' ORDER BY r.id LIMIT 1`, [mbno]);
      return open ? { id: open.id as string, fresh: false } : { id: await this.insert(db, mbno, 'share', null, null, null), fresh: true };
    });
    const view = await this.staffOne(this.ds, id);
    if (fresh) await this.log('STAFF_CERTIFICATE_START', view, user);
    return view;
  }

  /** The text of a balance certificate, to print and sign. The other two are printed from their own desktop windows. */
  async balancePaper(user: StaffUser, id: string) {
    const r = await this.staffOne(this.ds, id);
    await this.assertMay(user, r.kind);
    if (r.kind !== 'balance') throw new BadRequestException({ statusCode: 400, code: 'NOT_A_BALANCE_CERTIFICATE', message: 'This certificate is printed from its own window.' });
    if (r.status !== 'IN_REVIEW') throw this.decided();
    const [quick, [savings], [society], workingDate] = await Promise.all([
      this.balances.getQuickBalance(r.mbno), // the figures of the desktop Member Balance
      this.ds.query(`SELECT COALESCE(sum(balance), 0)::float8 AS total FROM sbmaster WHERE mbno = $1`, [r.mbno]),
      this.ds.query(`SELECT name, address, regno, phone1 FROM society_details LIMIT 1`),
      getWorkingDateText(this.ds),
    ]);
    if (!society?.name) throw conflict('SOCIETY_DETAILS_MISSING', 'The name and address of the society are not set. Fill them in first.');
    const text = balanceCertificateText({
      society: { name: society.name, address: society.address ?? '', regNo: society.regno ?? '', phone: society.phone1 ?? '' },
      certificateNo: `BC-${r.mbno}-${id}`,
      date: String(workingDate ?? systemDateText()).slice(0, 10), // the books are open on the Day-End working date, not on the clock of the PC
      memberNo: r.mbno,
      memberName: r.name,
      purpose: r.purpose,
      shares: quick.shares,
      deposit: quick.compulsoryDeposit,
      savings: savings.total,
      loans: quick.totalLoans,
    });
    await this.log('STAFF_CERTIFICATE_PAPER', r, user);
    return { text };
  }

  /** Keeps the scan; the member sees nothing yet. A newer scan replaces the one before. */
  async upload(user: StaffUser, id: string, file: Buffer | undefined) {
    await this.assertMay(user, (await this.staffOne(this.ds, id)).kind);
    const pdf = await scanToPdf(file);
    const view = await this.change(id, async (db) => {
      await db.query(`UPDATE mobile_certificate SET pdf = $2, pdf_sha256 = $3, uploaded_by = $4, uploaded_at = now() WHERE request_id = $1`, [id, pdf, sha256(pdf), user.name]);
    });
    await this.log('STAFF_CERTIFICATE_SCAN', view, user);
    return view;
  }

  async scan(user: StaffUser, id: string): Promise<Buffer> {
    const r = await this.staffOne(this.ds, id);
    await this.assertMay(user, r.kind);
    const [f] = await this.ds.query(`SELECT pdf FROM mobile_certificate WHERE request_id = $1`, [id]);
    if (!f?.pdf) throw new NotFoundException({ statusCode: 404, code: 'SCAN_MISSING', message: 'There is no scan yet.' });
    await this.log('STAFF_CERTIFICATE_VIEW', r, user);
    return f.pdf;
  }

  /** `version` = the scan on the screen of the staff user: a scan that a colleague put there since is never given unseen. */
  async give(user: StaffUser, id: string, version: string) {
    await this.assertMay(user, (await this.staffOne(this.ds, id)).kind);
    const view = await this.change(id, async (db, now) => {
      if (!now.scan) throw conflict('SCAN_MISSING', 'Upload the scan of the signed certificate first.');
      if (now.scan.version !== version) throw conflict('CERTIFICATE_CHANGED', 'There is a newer scan. Check it first.');
      if (now.runningLoan) throw loansRunning('This member has a running loan. A no-dues certificate cannot be given.');
      await this.decide(db, id, 'READY', user);
    });
    await this.log('STAFF_CERTIFICATE_GIVEN', view, user);
    return view;
  }

  async refuse(user: StaffUser, id: string, reason: string) {
    await this.assertMay(user, (await this.staffOne(this.ds, id)).kind);
    const view = await this.change(id, async (db) => {
      await db.query(`UPDATE mobile_certificate SET reason = $2 WHERE request_id = $1`, [id, reason]);
      await this.decide(db, id, 'REFUSED', user);
    });
    await this.log('STAFF_CERTIFICATE_REFUSED', view, user);
    return view;
  }

  /** The wrong paper was given: it leaves the app at once and the scan is removed. The audit trail keeps its hash. */
  async takeBack(user: StaffUser, id: string) {
    const before = await this.staffOne(this.ds, id);
    await this.assertMay(user, before.kind);
    const view = await this.change(id, async (db) => {
      await db.query(`UPDATE mobile_request SET status = 'NEW', handled_by = NULL, handled_at = NULL, updated_at = now() WHERE id = $1`, [id]);
      await db.query(`UPDATE mobile_certificate SET pdf = NULL, pdf_sha256 = NULL, uploaded_by = NULL, uploaded_at = NULL WHERE request_id = $1`, [id]);
    }, 'READY');
    await this.log('STAFF_CERTIFICATE_TAKEN_BACK', before, user);
    return view;
  }

  // ───────────── staff helpers ─────────────

  /** One change of a request at a time, and only from the step the button belongs to. */
  private async change(id: string, work: (db: Db, now: ReturnType<typeof staffView>) => Promise<void>, from: CertificateStatus = 'IN_REVIEW') {
    return this.ds.transaction(async (db) => {
      await db.query(`SELECT 1 FROM mobile_request WHERE id = $1 FOR UPDATE`, [id]);
      const now = await this.staffOne(db, id);
      if (now.status !== from) throw this.decided();
      await work(db, now);
      return this.staffOne(db, id);
    });
  }

  private decided() {
    return conflict('CERTIFICATE_CHANGED', 'This certificate was changed by someone else. Look at it again.');
  }

  private decide(db: Db, id: string, status: CertificateStatus, user: StaffUser) {
    return db.query(`UPDATE mobile_request SET status = $2, handled_by = $3, handled_at = now(), updated_at = now() WHERE id = $1`, [id, toStored[status], user.name]);
  }

  private async staffOne(db: Db, id: string) {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    const [r] = await db.query(`${STAFF_SELECT} WHERE r.id = $1 AND r.type = $2`, [id, KIND_CERTIFICATE]);
    if (!r) throw notFound();
    return staffView(r);
  }

  private async mayHandle(user: StaffUser): Promise<Record<CertificateKind, boolean>> {
    const [u] = await this.ds.query(`SELECT userlevelid FROM usermaster WHERE userid = $1`, [user.id]);
    const allowed = u ? await this.auth.getAllowedActions(user.id, Number(u.userlevelid)) : []; // null = administrator, everything
    return Object.fromEntries(CERTIFICATE_KINDS.map((k) => [k, allowed === null || WINDOW_RIGHTS[k].some((a) => allowed.includes(a))])) as Record<CertificateKind, boolean>;
  }

  private async assertMay(user: StaffUser, kind: CertificateKind): Promise<void> {
    if ((await this.mayHandle(user))[kind]) return;
    throw new ForbiddenException({ statusCode: 403, code: 'MENU_RIGHT_REQUIRED', message: 'Your user level does not have the right to the window of this certificate. Ask an administrator (Configure UserLevel Default Rights).' });
  }

  private log(event: string, r: { id: string; mbno: string; kind: string; scan: { version: string } | null }, user: StaffUser) {
    return this.audit.log({ event, result: 'OK', mbno: r.mbno, detail: { by: user.name, id: r.id, kind: r.kind, ...(r.scan ? { scan: r.scan.version } : {}) } });
  }
}
