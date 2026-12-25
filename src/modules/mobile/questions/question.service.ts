import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { MobileAuditService } from '../audit/mobile-audit.service';
import { FeatureFlagService } from '../data/feature-flag.service';
import { MOBILE_DS, MOBILE_OFFICE_TZ } from '../mobile.constants';
import { decodeBefore, encodeBefore, KIND_QUESTION, QuestionStatus, QuestionTopic, toStatus, toStored } from './question.types';

type Db = Pick<EntityManager, 'query'>;

/** Same definitions as database/migrations/create-mobile-tables.sql and add-mobile-questions.sql. Only adds what is missing. */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS mobile_request (
     id bigserial PRIMARY KEY, mbno numeric(18,0) NOT NULL, type varchar(40) NOT NULL, status varchar(20) NOT NULL DEFAULT 'NEW',
     payload jsonb, handled_by varchar(100), handled_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS mobile_request_message (
     id bigserial PRIMARY KEY, request_id bigint NOT NULL REFERENCES mobile_request(id) ON DELETE CASCADE, sender varchar(10) NOT NULL,
     sender_name varchar(100), body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS idx_mobile_request_message_req ON mobile_request_message (request_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS mobile_question (
     request_id bigint PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE, topic varchar(20) NOT NULL,
     opened_by varchar(100), opened_at timestamptz, seen_message_id bigint NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS mobile_request_key (
     mbno numeric(18,0) NOT NULL, key varchar(100) NOT NULL, request_id bigint NOT NULL REFERENCES mobile_request(id) ON DELETE CASCADE,
     message_id bigint NOT NULL REFERENCES mobile_request_message(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (mbno, key))`,
  `INSERT INTO mobile_feature_flag (key, enabled, description) VALUES ('requests', false, 'Questions to the office') ON CONFLICT (key) DO NOTHING`,
];

// r = mobile_request, q = mobile_question
const COLUMNS = `r.id::text AS id, r.mbno::text AS mbno, r.status, r.created_at, r.updated_at, r.handled_by, r.handled_at, q.topic, q.opened_by, q.opened_at,
  (SELECT m.body FROM mobile_request_message m WHERE m.request_id = r.id ORDER BY m.id LIMIT 1) AS first_text,
  EXISTS (SELECT 1 FROM mobile_request_message m WHERE m.request_id = r.id AND m.sender = 'STAFF' AND m.id > q.seen_message_id) AS unread`;
const FROM = `FROM mobile_request r JOIN mobile_question q ON q.request_id = r.id`;

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);
const notFound = () => new NotFoundException({ statusCode: 404, code: 'QUESTION_NOT_FOUND', message: 'This question was not found' });

const summary = (r: any) => {
  const status = toStatus(r.status);
  return {
    id: r.id as string,
    topic: r.topic as QuestionTopic,
    status,
    text: r.first_text as string,
    sentAt: iso(r.created_at),
    // both are empty again when the member writes more: the question is back at step one
    readAt: status === 'SENT' ? null : iso(r.opened_at ?? r.handled_at),
    answeredAt: status === 'ANSWERED' ? iso(r.handled_at) : null,
    unreadAnswer: !!r.unread,
  };
};

/**
 * COM-04: a member asks the office, staff answer in the Mobile Control Center, the member reads the answer in the app.
 * Never put the text of a message, a name or a phone number in a log line or in the audit trail: only ids.
 */
@Injectable()
export class QuestionService implements OnModuleInit {
  private readonly logger = new Logger(QuestionService.name);
  private readonly questionsPerDay: number;
  private readonly messagesPerDay: number;

  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly flags: FeatureFlagService,
    private readonly audit: MobileAuditService,
    config: ConfigService,
  ) {
    this.questionsPerDay = Math.max(1, Number(config.get('MOBILE_QUESTIONS_PER_DAY', 5)) || 5);
    this.messagesPerDay = Math.max(1, Number(config.get('MOBILE_QUESTION_MESSAGES_PER_DAY', 20)) || 20);
  }

  async onModuleInit(): Promise<void> {
    try {
      for (const sql of TABLES) await this.ds.query(sql);
    } catch (e) {
      this.logger.error(`The tables for members' questions could not be made: ${(e as Error).message}`);
    }
  }

  // ───────────── member ─────────────

  async list(mbno: string, cursor?: string, limit = 20) {
    await this.flags.assertOn('requests');
    const size = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
    const rows: any[] = await this.ds.query(
      `SELECT ${COLUMNS} ${FROM} WHERE r.mbno = $1 AND r.type = $2 AND ($3::bigint IS NULL OR r.id < $3::bigint) ORDER BY r.id DESC LIMIT $4`,
      [mbno, KIND_QUESTION, decodeBefore(cursor), size + 1],
    );
    const shown = rows.slice(0, size);
    return { questions: shown.map(summary), nextCursor: rows.length > size ? encodeBefore(shown[shown.length - 1].id) : null };
  }

  async one(mbno: string, id: string) {
    await this.flags.assertOn('requests');
    return this.memberView(this.ds, mbno, id);
  }

  async ask(mbno: string, topic: QuestionTopic, text: string, key: string | undefined) {
    await this.flags.assertOn('requests');
    return this.asMember(mbno, key, async (db, sent) => {
      if (sent) {
        const before = await this.memberView(db, mbno, sent.requestId);
        // the first message of a question, with the same words and topic: the same POST sent again
        if (before.topic !== topic || before.messages[0].id !== sent.messageId || before.messages[0].text !== text) throw this.keyReused();
        return before;
      }
      await this.checkDay(db, mbno, true);
      const [request] = await db.query(`INSERT INTO mobile_request (mbno, type) VALUES ($1, $2) RETURNING id::text AS id`, [mbno, KIND_QUESTION]);
      await db.query(`INSERT INTO mobile_question (request_id, topic) VALUES ($1, $2)`, [request.id, topic]);
      await this.addMemberMessage(db, mbno, request.id, text, key!);
      return this.memberView(db, mbno, request.id);
    });
  }

  /** The member writes more. Whatever the step was, the question waits for the office again. */
  async writeMore(mbno: string, id: string, text: string, key: string | undefined) {
    await this.flags.assertOn('requests');
    return this.asMember(mbno, key, async (db, sent) => {
      const before = await this.memberView(db, mbno, id);
      if (sent) {
        const message = before.messages.find((m) => m.id === sent.messageId);
        if (!message || message.text !== text || before.messages[0].id === message.id) throw this.keyReused();
        return before;
      }
      await this.checkDay(db, mbno, false);
      await db.query(`UPDATE mobile_request SET status = 'NEW', updated_at = now() WHERE id = $1`, [id]);
      await this.addMemberMessage(db, mbno, id, text, key!);
      return this.memberView(db, mbno, id);
    });
  }

  /** `upTo` = the last message the app showed, so an answer that arrives in the same moment stays "new". */
  async markRead(mbno: string, id: string, upTo?: string) {
    await this.flags.assertOn('requests');
    const { messages } = await this.memberView(this.ds, mbno, id);
    const last = messages[messages.length - 1].id;
    const seen = upTo && BigInt(upTo) < BigInt(last) ? upTo : last;
    await this.ds.query(`UPDATE mobile_question SET seen_message_id = greatest(seen_message_id, $2::bigint) WHERE request_id = $1`, [id, seen]);
    const [r] = await this.ds.query(`SELECT ${COLUMNS} ${FROM} WHERE r.id = $1`, [id]);
    return { id, unreadAnswer: !!r?.unread };
  }

  private async memberView(db: Db, mbno: string, id: string) {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    // somebody else's question is "not found", exactly like one that does not exist
    const [r] = await db.query(`SELECT ${COLUMNS} ${FROM} WHERE r.id = $1 AND r.mbno = $2 AND r.type = $3`, [id, mbno, KIND_QUESTION]);
    if (!r) throw notFound();
    const messages = (await this.messages(db, id)).map((m) => ({ id: m.id, from: m.from, text: m.text, sentAt: m.sentAt }));
    return { ...summary(r), messages };
  }

  private async messages(db: Db, id: string) {
    const rows: any[] = await db.query(
      `SELECT id::text AS id, sender, sender_name, body, created_at FROM mobile_request_message WHERE request_id = $1 ORDER BY mobile_request_message.id`,
      [id],
    );
    return rows.map((m) => ({
      id: m.id as string, from: m.sender === 'STAFF' ? ('office' as const) : ('member' as const), text: m.body as string, sentAt: iso(m.created_at), by: m.sender_name as string | null,
    }));
  }

  /** One POST of a member at a time, so neither a repeated POST nor the daily limit can slip through between two calls. */
  private async asMember<T>(mbno: string, key: string | undefined, work: (db: Db, sent: { requestId: string; messageId: string } | null) => Promise<T>): Promise<T> {
    if (!key) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'The Idempotency-Key header is required' });
    if (!/^[\w.:-]{8,100}$/.test(key)) throw new BadRequestException({ statusCode: 400, code: 'IDEMPOTENCY_KEY_INVALID', message: 'The Idempotency-Key header must be 8 to 100 letters, digits or - _ . :' });
    return this.ds.transaction(async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('mobile_question'), hashtext($1))`, [mbno]);
      const [sent] = await db.query(`SELECT request_id::text AS "requestId", message_id::text AS "messageId" FROM mobile_request_key WHERE mbno = $1 AND key = $2`, [mbno, key]);
      return work(db, sent ?? null);
    });
  }

  private keyReused() {
    return new UnprocessableEntityException({ statusCode: 422, code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used for another message' });
  }

  private async checkDay(db: Db, mbno: string, isNew: boolean): Promise<void> {
    const [n] = await db.query(
      `SELECT count(*)::int AS messages, count(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM mobile_request_message e WHERE e.request_id = m.request_id AND e.id < m.id))::int AS questions
         FROM mobile_request_message m JOIN mobile_request r ON r.id = m.request_id
        WHERE r.mbno = $1 AND r.type = $2 AND m.sender = 'MEMBER'
          AND m.created_at >= date_trunc('day', now() AT TIME ZONE $3) AT TIME ZONE $3`,
      [mbno, KIND_QUESTION, MOBILE_OFFICE_TZ],
    );
    if (isNew && n.questions >= this.questionsPerDay) {
      throw new HttpException({ statusCode: 429, code: 'QUESTION_DAILY_LIMIT', message: `You can send ${this.questionsPerDay} new questions a day. Please try again tomorrow or visit the office.` }, 429);
    }
    if (n.messages >= this.messagesPerDay) {
      throw new HttpException({ statusCode: 429, code: 'MESSAGE_DAILY_LIMIT', message: `You can send ${this.messagesPerDay} messages a day. Please try again tomorrow or visit the office.` }, 429);
    }
  }

  private async addMemberMessage(db: Db, mbno: string, requestId: string, text: string, key: string): Promise<void> {
    const [m] = await db.query(`INSERT INTO mobile_request_message (request_id, sender, body) VALUES ($1, 'MEMBER', $2) RETURNING id`, [requestId, text]);
    await db.query(`INSERT INTO mobile_request_key (mbno, key, request_id, message_id) VALUES ($1, $2, $3, $4)`, [mbno, key, requestId, m.id]);
  }

  // ───────────── staff ─────────────

  /** How many are at each step. Waiting for an answer = sent + read. */
  async counts() {
    const [n] = await this.ds.query(
      `SELECT count(*) FILTER (WHERE status = 'NEW')::int AS sent, count(*) FILTER (WHERE status = 'IN_REVIEW')::int AS read,
              count(*) FILTER (WHERE status = 'DONE')::int AS answered FROM mobile_request WHERE type = $1`,
      [KIND_QUESTION],
    );
    return { ...n, waiting: n.sent + n.read };
  }

  /** Questions that wait come first, the one that waits longest on top; answered ones follow, newest first. */
  async staffList(status: QuestionStatus | undefined, limit = 50) {
    const size = Math.min(Math.max(Math.trunc(limit) || 50, 1), 500);
    const [counts, rows] = await Promise.all([
      this.counts(),
      this.ds.query(
        `SELECT ${COLUMNS}, ${NAME} AS name ${FROM} LEFT JOIN member_master mm ON mm.mbno = r.mbno
          WHERE r.type = $1 AND ($2::text IS NULL OR r.status = $2)
          ORDER BY (r.status = 'DONE'), CASE WHEN r.status <> 'DONE' THEN r.updated_at END, r.handled_at DESC, r.id LIMIT $3`,
        [KIND_QUESTION, status ? toStored[status] : null, size + 1],
      ) as Promise<any[]>,
    ]);
    return { counts, questions: rows.slice(0, size).map(staffRow), more: rows.length > size };
  }

  /** Staff open a question: from now on the member sees "Read". */
  async open(id: string, staff: string) {
    const { view, first } = await this.ds.transaction(async (db) => {
      const r = await this.lock(db, id);
      if (r.status === 'NEW') {
        await db.query(`UPDATE mobile_request SET status = 'IN_REVIEW' WHERE id = $1`, [id]);
        await db.query(`UPDATE mobile_question SET opened_by = $2, opened_at = now() WHERE request_id = $1`, [id, staff.slice(0, 100)]);
      }
      return { view: await this.staffView(db, id), first: r.status === 'NEW' };
    });
    if (first) await this.audit.log({ event: 'STAFF_QUESTION_READ', result: 'OK', mbno: view.mbno, detail: { by: staff, id } });
    return view;
  }

  /**
   * `lastMessageId` = the last message on the screen of the staff user. When something newer is there (the member wrote more, a
   * colleague answered, the button was pressed twice) nothing is sent, so no answer goes out to words nobody has read.
   */
  async answer(id: string, text: string, lastMessageId: string, staff: string) {
    const view = await this.ds.transaction(async (db) => {
      await this.lock(db, id);
      const before = await this.messages(db, id);
      if (before[before.length - 1].id !== lastMessageId) {
        throw new ConflictException({ statusCode: 409, code: 'QUESTION_CHANGED', message: 'There is a newer message in this question. Read it first, then send your answer.' });
      }
      await db.query(`INSERT INTO mobile_request_message (request_id, sender, sender_name, body) VALUES ($1, 'STAFF', $2, $3)`, [id, staff.slice(0, 100), text]);
      await db.query(`UPDATE mobile_request SET status = 'DONE', handled_by = $2, handled_at = now(), updated_at = now() WHERE id = $1`, [id, staff.slice(0, 100)]);
      return this.staffView(db, id);
    });
    await this.audit.log({ event: 'STAFF_QUESTION_ANSWER', result: 'OK', mbno: view.mbno, detail: { by: staff, id } });
    return view;
  }

  private async lock(db: Db, id: string): Promise<{ status: string }> {
    if (!/^\d{1,18}$/.test(id)) throw notFound();
    const [r] = await db.query(`SELECT status FROM mobile_request WHERE id = $1 AND type = $2 FOR UPDATE`, [id, KIND_QUESTION]);
    if (!r) throw notFound();
    return r;
  }

  private async staffView(db: Db, id: string) {
    const [r] = await db.query(`SELECT ${COLUMNS}, ${NAME} AS name ${FROM} LEFT JOIN member_master mm ON mm.mbno = r.mbno WHERE r.id = $1`, [id]);
    return { ...staffRow(r), messages: await this.messages(db, id) };
  }
}

const NAME = `COALESCE(NULLIF(trim(mm.full_name), ''), trim(concat_ws(' ', mm.f_name, mm.m_name, mm.l_name)))`;

const staffRow = (r: any) => {
  const { unreadAnswer, ...s } = summary(r);
  return {
    ...s,
    mbno: r.mbno as string,
    name: (r.name as string) || '',
    lastMessageAt: iso(r.updated_at),
    openedBy: s.status === 'SENT' ? null : (r.opened_by as string | null),
    answeredBy: s.status === 'ANSWERED' ? (r.handled_by as string | null) : null,
    seenByMember: s.status === 'ANSWERED' && !unreadAnswer,
  };
};
