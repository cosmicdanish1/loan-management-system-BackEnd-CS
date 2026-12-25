import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthService } from '../../auth/auth.service';
import { MemberCrudService } from '../../member/services-v2/member-crud.service';
import { resolvePostingDate } from '../../shared/utils/posting-date';
import { AppCodeService } from '../access/app-code.service';
import { MemberDirectoryService } from '../access/member-directory.service';
import { MobileAuditService } from '../audit/mobile-audit.service';
import { StaffUser } from '../certificates/certificate-request.service';
import { FeatureFlagService } from '../data/feature-flag.service';
import { maskTail } from '../data/member-view.mappers';
import { MOBILE_DS, MOBILE_OFFICE_TZ } from '../mobile.constants';
import { decodeBefore, encodeBefore } from '../questions/question.types';
import {
  ChangeNotApplied, ChangeWhat, Detail, detailOf, digits10, effectAt, fieldsFor, KIND_CHANGE, OPEN_STORED, sameDetail, StaffChangeStatus, toStaffStatus, toStatus, toStored, versionOf, waitHours,
} from './change.types';

type Db = Pick<EntityManager, 'query'>;
const FLAG = 'changes';
/** Approving changes the member record, so it needs the right to the window that does the same on the desktop. */
const MEMBER_WINDOW = 'MEMBER_MASTER';
const TICK_MS = 60_000;

/** Same definition as database/migrations/add-mobile-changes.sql. Only adds what is missing. */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS mobile_change (
     request_id bigint PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE, mbno numeric(18,0) NOT NULL, request_key varchar(100) NOT NULL,
     device_id bigint NOT NULL, what varchar(10) NOT NULL, old_value varchar(200), old_relation varchar(25), new_value varchar(120) NOT NULL,
     new_relation varchar(25), why varchar(120), called_by varchar(100), called_by_id integer, called_at timestamptz, called_phone varchar(10),
     approved_by varchar(100), approved_by_id integer, approved_at timestamptz, paper boolean NOT NULL DEFAULT false, due_at timestamptz,
     problem varchar(20), problem_text varchar(300), reason varchar(300), reason_code varchar(20), UNIQUE (mbno, request_key))`,
  `INSERT INTO mobile_feature_flag (key, enabled, description) VALUES ('${FLAG}', false, 'Change my details (phone, address, nominee)') ON CONFLICT (key) DO NOTHING`,
];

// r = mobile_request, c = mobile_change
const COLUMNS = `r.id::text AS id, r.mbno::text AS mbno, r.status, r.created_at, r.handled_by, r.handled_at, c.what, c.old_value, c.old_relation, c.new_value, c.new_relation,
  c.why, c.called_by, c.called_by_id, c.called_at, c.called_phone, c.approved_by, c.approved_by_id, c.approved_at, c.due_at, c.problem, c.problem_text, c.reason, c.reason_code`;
const FROM = `FROM mobile_request r JOIN mobile_change c ON c.request_id = r.id`;
const NAME = `COALESCE(NULLIF(trim(mm.full_name), ''), trim(concat_ws(' ', mm.f_name, mm.m_name, mm.l_name)))`;
const LIVE = `phoneno, present_address, permanent_address, nominee_name, nominee_relation`;
/**
 * The phone that asked may still use the app, and nothing happened to the member's access since: no sign-out by the office, no block or
 * lock, no new activation code (lost phone, new phone, MPIN reset). Otherwise the request may be a thief's and must not go on.
 */
const ACCESS_OK = `(EXISTS (SELECT 1 FROM mobile_account a JOIN mobile_device d ON d.mbno = a.mbno AND d.id = c.device_id
    WHERE a.mbno = r.mbno AND a.status = 'ACTIVE' AND a.activated_at <= r.created_at AND NOT d.revoked
      AND NOT EXISTS (SELECT 1 FROM mobile_blocklist b WHERE b.kind = 'DEVICE' AND b.value = d.device_id_hash AND b.unblocked_at IS NULL))
  AND NOT EXISTS (SELECT 1 FROM mobile_activation_code k WHERE k.mbno = r.mbno AND k.issued_at > r.created_at))`;
const ACCESS_CHANGED_TEXT = 'Your access to the app changed after you asked. For your safety this request was ended. Please ask again.';

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);
/** pg through TypeORM answers an UPDATE ... RETURNING with [rows, count]. */
const rowsOf = (r: any): any[] => (Array.isArray(r?.[0]) ? r[0] : r) ?? [];
const notFound = () => new NotFoundException({ statusCode: 404, code: 'CHANGE_NOT_FOUND', message: 'This request was not found' });
const conflict = (code: string, message: string) => new ConflictException({ statusCode: 409, code, message });
const oldOf = (r: any): Detail => ({ value: r.old_value, relation: r.old_relation });
const nextOf = (r: any): Detail => ({ value: r.new_value, relation: r.new_relation });

/**
 * PRF-03: a member asks for another phone number, address or nominee. The office calls back on the number it has now, a person with the right to
 * Member Master approves (for phone and nominee not the caller), and the change is saved through the desktop member save: an address at
 * once, a phone number or nominee after the waiting time, in which the member can still stop it.
 * Never put a name, number, address or reason in a log line or the audit trail: only ids and which detail it is.
 */
@Injectable()
export class ChangeRequestService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ChangeRequestService.name);
  private readonly perDay: number;
  private readonly hours: number;
  private timer?: NodeJS.Timeout;
  private sweeping = false;
  /** Since when members can reach these routes without a break, as far as this server knows. */
  private reachableSince = new Date();

  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly flags: FeatureFlagService,
    private readonly audit: MobileAuditService,
    private readonly appCode: AppCodeService,
    private readonly directory: MemberDirectoryService,
    private readonly members: MemberCrudService,
    private readonly auth: AuthService,
    config: ConfigService,
  ) {
    this.perDay = Math.max(1, Number(config.get('MOBILE_CHANGES_PER_DAY', 3)) || 3);
    this.hours = waitHours(config.get('MOBILE_CHANGE_WAIT_HOURS', 24));
  }

  /** After every onModuleInit, so mobile_request is there on a new database too. The time of a change is in the database: a restart loses nothing. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      for (const sql of TABLES) await this.ds.query(sql);
    } catch (e) {
      this.logger.error(`The table for changes of details could not be made: ${(e as Error).message}`);
    }
    this.timer = setInterval(() => void this.sweep(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // ───────────── member ─────────────

  async list(mbno: string, cursor?: string, limit = 20) {
    await this.flags.assertOn(FLAG);
    const size = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
    const rows: any[] = await this.ds.query(
      `SELECT ${COLUMNS} ${FROM} WHERE r.mbno = $1 AND r.type = $2 AND ($3::bigint IS NULL OR r.id < $3::bigint) ORDER BY r.id DESC LIMIT $4`,
      [mbno, KIND_CHANGE, decodeBefore(cursor), size + 1],
    );
    const shown = rows.slice(0, size);
    return { changes: shown.map((r) => this.memberView(r)), nextCursor: rows.length > size ? encodeBefore(shown[shown.length - 1].id) : null };
  }

  async one(mbno: string, id: string) {
    await this.flags.assertOn(FLAG);
    return this.memberView(await this.own(this.ds, mbno, id));
  }

  /** The App Code approval is used up last, so a request that is refused for another reason does not cost the member a new code. */
  async ask(member: { mbno: string; deviceId: number }, wish: { what: ChangeWhat; value: string; relation?: string; why?: string }, key: string | undefined, approval: string | undefined) {
    await this.flags.assertOn(FLAG);
    if (!key) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'The Idempotency-Key header is required' });
    if (!/^[\w.:-]{8,100}$/.test(key)) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_INVALID', message: 'The Idempotency-Key header must be 8 to 100 letters, digits or - _ . :' });
    const { mbno } = member;
    const next: Detail = { value: wish.value, relation: wish.what === 'nominee' ? wish.relation! : null };
    const why = wish.why || null;
    return this.ds.transaction(async (db) => {
      // one request of a member at a time, so neither a repeated send nor a limit can slip through between two calls
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('mobile_change'), hashtext($1))`, [mbno]);
      const [sent] = await db.query(`SELECT ${COLUMNS} ${FROM} WHERE c.mbno = $1 AND c.request_key = $2`, [mbno, key]);
      if (sent) {
        if (sent.what !== wish.what || sent.new_value !== next.value || sent.new_relation !== next.relation || sent.why !== why) {
          throw new UnprocessableEntityException({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used for another request' });
        }
        return this.memberView(sent);
      }
      const now = await this.live(db, mbno, wish.what);
      if (sameDetail(wish.what, now, next)) throw conflict('CHANGE_SAME', 'The office already has this.');
      const [open] = await db.query(`SELECT 1 ${FROM} WHERE r.mbno = $1 AND r.type = $2 AND c.what = $3 AND r.status = ANY($4) LIMIT 1`, [mbno, KIND_CHANGE, wish.what, OPEN_STORED]);
      if (open) throw conflict('CHANGE_OPEN', 'You already asked to change this. Stop that request first if you want something else.');
      const [today] = await db.query(
        `SELECT count(*)::int AS n FROM mobile_request WHERE mbno = $1 AND type = $2 AND created_at >= date_trunc('day', now() AT TIME ZONE $3) AT TIME ZONE $3`,
        [mbno, KIND_CHANGE, MOBILE_OFFICE_TZ],
      );
      if (today.n >= this.perDay) {
        throw new HttpException({ statusCode: 429, code: 'CHANGE_DAILY_LIMIT', message: `You can ask for ${this.perDay} changes a day. Please try again tomorrow or visit the office.` }, 429);
      }
      await this.appCode.requireApproval(member, 'CHANGE_REQUEST', approval);
      const [r] = await db.query(`INSERT INTO mobile_request (mbno, type) VALUES ($1, $2) RETURNING id::text AS id`, [mbno, KIND_CHANGE]);
      await db.query(
        `INSERT INTO mobile_change (request_id, mbno, request_key, device_id, what, old_value, old_relation, new_value, new_relation, why) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [r.id, mbno, key, member.deviceId, wish.what, now.value, now.relation, next.value, next.relation, why],
      );
      return this.memberView(await this.own(db, mbno, r.id));
    });
  }

  /** Works until the change has taken effect. Needs no App Code: stopping is always the safe direction. */
  async stop(mbno: string, id: string) {
    await this.flags.assertOn(FLAG);
    await this.own(this.ds, mbno, id);
    // one statement: it either wins against the change that takes effect in the same moment, or sees that it is done
    await this.ds.query(`UPDATE mobile_request SET status = 'STOPPED', handled_by = 'member', handled_at = now(), updated_at = now() WHERE id = $1 AND mbno = $2 AND type = $3 AND status = ANY($4)`,
      [id, mbno, KIND_CHANGE, OPEN_STORED]);
    const r = await this.own(this.ds, mbno, id);
    if (r.status !== 'STOPPED') throw conflict('CHANGE_ENDED', 'This request is already finished.');
    return this.memberView(r);
  }

  private memberView(r: any) {
    const status = toStatus(r.status);
    const show = (d: Detail) => ({ value: r.what === 'phone' ? maskTail(digits10(d.value)) : d.value, relation: d.relation });
    const at = (s: string) => (r.status === s ? iso(r.handled_at) : null);
    return {
      id: r.id as string,
      what: r.what as ChangeWhat,
      /** What the office had when the member asked (or, after the approval, what it had then). */
      now: show(oldOf(r)),
      next: show(nextOf(r)),
      why: r.why as string | null,
      status,
      sentAt: iso(r.created_at),
      calledBackAt: iso(r.called_at),
      approvedAt: iso(r.approved_at),
      takesEffectAt: r.status === 'APPROVED' ? effectAt(new Date(r.due_at), this.reachableSince).toISOString() : null,
      changedAt: at('DONE'),
      refusedAt: at('REJECTED'),
      refusedCode: r.status === 'REJECTED' ? (r.reason_code as 'OFFICE' | 'ACCESS_CHANGED') : null,
      refusedReason: r.status === 'REJECTED' ? (r.reason as string) : null,
      stoppedAt: at('STOPPED'),
      canStop: OPEN_STORED.includes(r.status),
    };
  }

  /** Somebody else's request is "not found", exactly like one that does not exist. */
  private async own(db: Db, mbno: string, id: string): Promise<any> {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    const [r] = await db.query(`SELECT ${COLUMNS} ${FROM} WHERE r.id = $1 AND r.mbno = $2 AND r.type = $3`, [id, mbno, KIND_CHANGE]);
    if (!r) throw notFound();
    return r;
  }

  private async live(db: Db, mbno: string, what: ChangeWhat): Promise<Detail> {
    const [m] = await db.query(`SELECT ${LIVE} FROM member_master WHERE mbno = $1`, [mbno]);
    if (!m) throw new NotFoundException({ statusCode: 404, code: 'MEMBER_NOT_FOUND', message: 'Member not found' });
    return detailOf(what, m);
  }

  // ───────────── staff ─────────────

  async counts() {
    const [n] = await this.ds.query(
      `SELECT count(*) FILTER (WHERE status = 'NEW')::int AS sent, count(*) FILTER (WHERE status = 'IN_REVIEW')::int AS "calledBack", count(*) FILTER (WHERE status = 'APPROVED')::int AS waiting
         FROM mobile_request WHERE type = $1`,
      [KIND_CHANGE],
    );
    return n as { sent: number; calledBack: number; waiting: number };
  }

  /** What the office has to do comes first, longest waiting on top. No values here: they are only in the request that is opened. */
  async staffList(status: StaffChangeStatus | undefined, limit = 50) {
    const size = Math.min(Math.max(Math.trunc(limit) || 50, 1), 500);
    const [on, counts, rows] = await Promise.all([
      this.flags.isOn(FLAG),
      this.counts(),
      this.ds.query(
        `SELECT r.id::text AS id, r.mbno::text AS mbno, r.status, r.created_at, c.what, c.problem, ${NAME} AS name ${FROM} LEFT JOIN member_master mm ON mm.mbno = r.mbno
          WHERE r.type = $1 AND ($2::text IS NULL OR r.status = $2)
          ORDER BY CASE WHEN r.status IN ('NEW', 'IN_REVIEW') THEN 0 WHEN r.status = 'APPROVED' THEN 1 ELSE 2 END, CASE WHEN r.status = ANY($4) THEN r.id END, r.id DESC LIMIT $3`,
        [KIND_CHANGE, status ? toStored[status] : null, size + 1, OPEN_STORED],
      ) as Promise<any[]>,
    ]);
    return {
      on,
      counts,
      changes: rows.slice(0, size).map((r) => ({ id: r.id as string, mbno: r.mbno as string, name: (r.name as string) || '', what: r.what as ChangeWhat, status: toStaffStatus(r.status), sentAt: iso(r.created_at), problem: r.problem as string | null })),
      more: rows.length > size,
    };
  }

  /** Everything staff need for one request: old and new side by side, and the number to call. */
  async staffOne(user: StaffUser, id: string, db: Db = this.ds) {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    const [r] = await db.query(
      `SELECT ${COLUMNS}, ${NAME} AS name, ${ACCESS_OK} AS access_ok, ${LIVE.split(', ').map((f) => `mm.${f}`).join(', ')} ${FROM} LEFT JOIN member_master mm ON mm.mbno = r.mbno WHERE r.id = $1 AND r.type = $2`,
      [id, KIND_CHANGE],
    );
    if (!r) throw notFound();
    const what = r.what as ChangeWhat;
    const status = toStaffStatus(r.status);
    const open = OPEN_STORED.includes(r.status);
    const now = open ? detailOf(what, r) : oldOf(r);
    const phone = digits10(r.phoneno) || null;
    const quality = await this.directory.phoneQuality(phone);
    return {
      id: r.id as string,
      mbno: r.mbno as string,
      name: (r.name as string) || '',
      what,
      status,
      now,
      next: nextOf(r),
      why: r.why as string | null,
      version: versionOf(now),
      /** Somebody changed this detail in Member Master after the member asked. */
      changedSince: open && !sameDetail(what, now, oldOf(r)),
      phone,
      phoneStatus: quality.status,
      phoneSharedCount: quality.sharedCount,
      /** The number was changed after the call-back: call again. */
      calledOldNumber: status === 'CALLED_BACK' && r.called_phone !== phone,
      accessOk: !open || !!r.access_ok,
      mayApprove: await this.mayApprove(user.id),
      needsOther: this.needsSecond(what) && r.called_by_id !== null && Number(r.called_by_id) === user.id,
      sentAt: iso(r.created_at),
      calledAt: iso(r.called_at),
      calledBy: r.called_by as string | null,
      approvedAt: iso(r.approved_at),
      approvedBy: r.approved_by as string | null,
      takesEffectAt: status === 'WAITING' ? effectAt(new Date(r.due_at), this.reachableSince).toISOString() : null,
      endedAt: open ? null : iso(r.handled_at),
      endedBy: open ? null : (r.handled_by as string | null),
      refusedReason: status === 'REFUSED' ? (r.reason as string) : null,
      problem: open ? (r.problem as string | null) : null,
      problemText: open ? (r.problem_text as string | null) : null,
      waitHours: what === 'address' ? 0 : this.hours,
    };
  }

  /** `phone` = the number on the screen that was called. Only the number the society has now counts, never one the member gives. */
  async calledBack(user: StaffUser, id: string, phone: string) {
    const view = await this.change(user, id, ['SENT', 'CALLED_BACK'], async (db, now) => {
      this.assertCallable(now);
      if (now.phone !== phone) throw conflict('PHONE_CHANGED', 'The registered number was changed in the meantime. Call the number that is shown now.');
      await db.query(`UPDATE mobile_request SET status = 'IN_REVIEW', updated_at = now() WHERE id = $1`, [id]);
      await db.query(`UPDATE mobile_change SET called_by = $2, called_by_id = $3, called_at = now(), called_phone = $4, problem = NULL, problem_text = NULL WHERE request_id = $1`, [id, user.name, user.id, phone]);
    });
    await this.log('STAFF_CHANGE_CALLED', view, user.name);
    return view;
  }

  /** `seen` = the version of the old value on the screen. An address changes now; the others wait. */
  async approve(user: StaffUser, id: string, seen: string, paper: boolean) {
    if (!(await this.mayApprove(user.id))) {
      throw new ForbiddenException({ statusCode: 403, code: 'MENU_RIGHT_REQUIRED', message: 'Your user level does not have the right to Member Master. Ask an administrator (Configure UserLevel Default Rights).' });
    }
    if (!(await this.flags.isOn(FLAG))) throw conflict('CHANGES_OFF', 'Changes from the app are switched off, so the member could not stop this one. Switch them on first (App controls).');
    const view = await this.change(user, id, ['CALLED_BACK'], async (db, now) => {
      this.assertCallable(now);
      if (now.needsOther) throw conflict('SECOND_PERSON_NEEDED', 'You made the call. Another person must approve a new phone number or nominee.');
      if (now.calledOldNumber) throw conflict('PHONE_CHANGED', 'The registered number was changed after the call. Call the member again.');
      if (now.version !== seen) throw this.changedMeanwhile();
      if (now.what === 'nominee' && !paper) throw conflict('PAPER_MISSING', 'A new nominee needs the signed nominee form first.');
      if (now.what === 'phone') {
        // the rule of the desktop save (one number, one member), asked now so nobody waits a day for a refusal
        const [taken] = await db.query(`SELECT mbno::text AS mbno FROM member_master WHERE regexp_replace(COALESCE(phoneno, ''), '\\D', '', 'g') = $1 AND mbno <> $2 LIMIT 1`, [now.next.value, now.mbno]);
        if (taken) throw conflict('PHONE_TAKEN', `This mobile number is already registered to member ${taken.mbno}. Two members cannot share one mobile number.`);
      }
      await db.query(`UPDATE mobile_request SET status = 'APPROVED', updated_at = now() WHERE id = $1`, [id]);
      await db.query(
        `UPDATE mobile_change SET approved_by = $2, approved_by_id = $3, approved_at = now(), due_at = now() + make_interval(secs => $4), paper = $5, old_value = $6, old_relation = $7,
                problem = NULL, problem_text = NULL WHERE request_id = $1`,
        [id, user.name, user.id, now.waitHours * 3600, now.what === 'nominee', now.now.value, now.now.relation],
      );
    });
    await this.log('STAFF_CHANGE_APPROVED', view, user.name);
    if (view.waitHours > 0) return view;
    await this.apply(id);
    return this.staffOne(user, id);
  }

  /** Possible until the change has taken effect. */
  async refuse(user: StaffUser, id: string, reason: string) {
    const view = await this.change(user, id, ['SENT', 'CALLED_BACK', 'WAITING'], async (db) => {
      await db.query(`UPDATE mobile_change SET reason = $2, reason_code = 'OFFICE' WHERE request_id = $1`, [id, reason]);
      await db.query(`UPDATE mobile_request SET status = 'REJECTED', handled_by = $2, handled_at = now(), updated_at = now() WHERE id = $1`, [id, user.name]);
    });
    await this.log('STAFF_CHANGE_REFUSED', view, user.name);
    return view;
  }

  // ───────────── staff helpers ─────────────

  /** Phone and nominee: whoever called may not approve (owner's decision, 25 Dec 2026). */
  private needsSecond(what: ChangeWhat): boolean {
    return what !== 'address';
  }

  private assertCallable(now: { phoneStatus: string; accessOk: boolean }): void {
    if (!now.accessOk) throw conflict('ACCESS_CHANGED', 'The access of this member to the app changed after the request. It cannot go on; the member must ask again.');
    if (now.phoneStatus !== 'OK') throw conflict('PHONE_NOT_USABLE', 'There is no usable registered number to call. Refuse the request: the member must visit the office with an ID.');
  }

  /** One change of a request at a time, and only from a step the button belongs to. */
  private async change(user: StaffUser, id: string, from: StaffChangeStatus[], work: (db: Db, now: Awaited<ReturnType<ChangeRequestService['staffOne']>>) => Promise<void>) {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    return this.ds.transaction(async (db) => {
      await db.query(`SELECT 1 FROM mobile_request WHERE id = $1 FOR UPDATE`, [id]);
      const now = await this.staffOne(user, id, db);
      if (!from.includes(now.status)) throw this.changedMeanwhile();
      await work(db, now);
      return this.staffOne(user, id, db);
    });
  }

  private changedMeanwhile() {
    return conflict('CHANGE_CHANGED', 'This request was changed in the meantime. Look at it again.');
  }

  private async mayApprove(userId: number): Promise<boolean> {
    const [u] = await this.ds.query(`SELECT userlevelid FROM usermaster WHERE userid = $1`, [userId]);
    if (!u) return false;
    const allowed = await this.auth.getAllowedActions(userId, Number(u.userlevelid)); // null = administrator, everything
    return allowed === null || allowed.includes(MEMBER_WINDOW);
  }

  private log(event: string, r: { id: string; mbno: string; what: string }, by: string, more: Record<string, unknown> = {}) {
    return this.audit.log({ event, result: 'OK', mbno: r.mbno, detail: { by, id: r.id, what: r.what, ...more } });
  }

  // ───────────── taking effect ─────────────

  /** Every minute: ends requests whose phone lost its access, then saves the changes whose time has come. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const ended = rowsOf(await this.ds.query(
        `WITH gone AS (
           UPDATE mobile_request r SET status = 'REJECTED', handled_by = 'system', handled_at = now(), updated_at = now()
             FROM mobile_change c WHERE c.request_id = r.id AND r.type = $1 AND r.status = ANY($2) AND NOT ${ACCESS_OK} RETURNING r.id)
         UPDATE mobile_change c SET reason = $3, reason_code = 'ACCESS_CHANGED' FROM gone WHERE c.request_id = gone.id RETURNING c.request_id::text AS id, c.mbno::text AS mbno, c.what`,
        [KIND_CHANGE, OPEN_STORED, ACCESS_CHANGED_TEXT],
      ));
      for (const r of ended) await this.log('CHANGE_ENDED_ACCESS', r, 'system');

      if (!(await this.flags.isOn(FLAG))) {
        this.reachableSince = new Date(); // members cannot stop anything now, so nothing takes effect
        return;
      }
      const waiting: any[] = await this.ds.query(`SELECT r.id::text AS id, c.due_at ${FROM} WHERE r.type = $1 AND r.status = 'APPROVED' AND c.due_at <= now() ORDER BY c.due_at`, [KIND_CHANGE]);
      for (const w of waiting) if (effectAt(new Date(w.due_at), this.reachableSince) <= new Date()) await this.apply(w.id);
    } catch (e) {
      this.logger.error(`Changes of details could not be looked at, trying again in a minute: ${(e as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Saves one approved change through the desktop member save. The request is marked as done inside the transaction of that save, so it
   * happens once or not at all, also with two servers, a crash, or a member who stops it in the same moment.
   */
  private async apply(id: string): Promise<void> {
    const [r] = await this.ds.query(`SELECT ${COLUMNS} ${FROM} WHERE r.id = $1 AND r.type = $2 AND r.status = 'APPROVED'`, [id, KIND_CHANGE]);
    if (!r) return;
    try {
      if (!(await this.mayApprove(Number(r.approved_by_id)))) return await this.handBack(r, 'APPROVER', null);
      for (let round = 1; ; round++) {
        try {
          await this.save(r);
          break;
        } catch (e) {
          if (!(e instanceof ChangeNotApplied) || e.outcome !== 'AGAIN' || round >= 3) throw e;
        }
      }
      await this.log('CHANGE_APPLIED', r, r.approved_by);
    } catch (e) {
      if (e instanceof ChangeNotApplied) {
        if (e.outcome === 'HELD') await this.handBack(r, 'CHANGED', null);
        return; // ENDED: stopped, refused or done by somebody else. AGAIN: the next minute.
      }
      if (e instanceof HttpException && e.getStatus() < 500) {
        const said = (e.getResponse() as any)?.message ?? e.message;
        await this.handBack(r, 'RULES', (Array.isArray(said) ? said.join(' ') : String(said)).slice(0, 300));
        return;
      }
      this.logger.error(`Change of details ${id} could not be saved, trying again in a minute: ${(e as Error).name}`);
    }
  }

  private async save(r: any): Promise<void> {
    const what = r.what as ChangeWhat;
    const [m] = await this.ds.query(`SELECT f_name, officeno FROM member_master WHERE mbno = $1`, [r.mbno]);
    const { date } = await resolvePostingDate(this.ds, MEMBER_WINDOW);
    // first name and office are only sent because the save asks for them; the check below makes sure they are still the stored ones
    const data = { mbno: r.mbno, f_name: m?.f_name, officeno: m?.officeno, ...fieldsFor(what, oldOf(r), nextOf(r), date) };
    await this.members.saveMemberMaster(data, r.approved_by, async (db, basis) => {
      const [now] = await db.query(`SELECT * FROM member_master WHERE mbno = $1 FOR UPDATE`, [r.mbno]);
      // the save writes the whole row back, so it must be based on the row as it is at this moment
      if (!basis || JSON.stringify(now) !== JSON.stringify(basis) || now.f_name !== m?.f_name || now.officeno !== m?.officeno) throw new ChangeNotApplied('AGAIN');
      const stands = detailOf(what, now);
      if (!sameDetail(what, stands, oldOf(r)) && !sameDetail(what, stands, nextOf(r))) throw new ChangeNotApplied('HELD');
      const done = rowsOf(await db.query(
        `UPDATE mobile_request r SET status = 'DONE', handled_by = $2, handled_at = now(), updated_at = now()
           FROM mobile_change c WHERE c.request_id = r.id AND r.id = $1 AND r.status = 'APPROVED' AND c.due_at <= now() AND ${ACCESS_OK} RETURNING r.id`,
        [r.id, r.approved_by],
      ));
      if (!done.length) throw new ChangeNotApplied('ENDED');
    });
  }

  /** The change could not be made: staff look at it again, with a new call and a new approval. */
  private async handBack(r: any, problem: 'CHANGED' | 'RULES' | 'APPROVER', text: string | null): Promise<void> {
    const back = await this.ds.transaction(async (db) => {
      const hit = rowsOf(await db.query(`UPDATE mobile_request SET status = 'NEW', updated_at = now() WHERE id = $1 AND status = 'APPROVED' RETURNING id`, [r.id]));
      if (hit.length) {
        await db.query(
          `UPDATE mobile_change SET problem = $2, problem_text = $3, called_by = NULL, called_by_id = NULL, called_at = NULL, called_phone = NULL,
                  approved_by = NULL, approved_by_id = NULL, approved_at = NULL, due_at = NULL, paper = false WHERE request_id = $1`,
          [r.id, problem, text],
        );
      }
      return hit.length > 0;
    });
    if (back) await this.log('CHANGE_HANDED_BACK', r, 'system', { problem });
  }
}
