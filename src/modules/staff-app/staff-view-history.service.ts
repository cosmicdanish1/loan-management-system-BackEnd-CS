import { Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { runAsJob } from '../../common/logging/job-context';
import { StaffPhone } from '../auth/staff-phone';

export const HISTORY_DAYS = 365;

export interface ViewFilter {
  userId?: number;
  memberNo?: string;
  /** Whole days, yyyy-mm-dd, both included. */
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const dayStart = (day: string, plus = 0): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + plus);
};

/**
 * ES-1252: who opened which member on a phone, and when. Never the figures, never what was typed in the search. Rows are only
 * added, and leave by age; names are copied in, so the history stays readable after a phone or a user is gone.
 */
@Injectable()
export class StaffViewHistoryService implements OnModuleInit {
  private readonly logger = new Logger(StaffViewHistoryService.name);

  constructor(private readonly db: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.db.query(`CREATE TABLE IF NOT EXISTS staff_member_views (
        id bigserial PRIMARY KEY,
        viewed_at timestamptz NOT NULL DEFAULT now(),
        user_id integer NOT NULL,
        username varchar(100) NOT NULL,
        phone_id integer NOT NULL,
        phone_name varchar(60) NOT NULL,
        mbno numeric NOT NULL
      )`);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_staff_member_views_at ON staff_member_views (viewed_at)`);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_staff_member_views_mbno ON staff_member_views (mbno)`);
    } catch (e) {
      this.logger.error(`The table for the phone view history could not be made: ${(e as Error).message}`); // the desktop must still start
    }
  }

  /** Goes before the answer: a view that cannot be recorded is not shown. */
  async record(phone: StaffPhone, memberNo: string): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO staff_member_views (user_id, username, phone_id, phone_name, mbno) VALUES ($1, $2, $3, $4, $5::numeric)`,
        [phone.userId, phone.username, phone.id, phone.name, memberNo],
      );
    } catch (e) {
      this.logger.error(`A member view could not be recorded, so it was refused: ${(e as Error).message}`);
      throw new ServiceUnavailableException('This member cannot be shown right now. Try again.');
    }
  }

  async list(f: ViewFilter) {
    const limit = f.limit ?? 50;
    const page = f.page ?? 1;
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      where.push(`${sql} $${values.length}`);
    };
    if (f.userId) add('user_id =', f.userId);
    if (f.memberNo) add('mbno =', f.memberNo);
    if (f.from) add('viewed_at >=', dayStart(f.from));
    if (f.to) add('viewed_at <', dayStart(f.to, 1));
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows, [{ total }]] = await Promise.all([
      this.db.query(
        `SELECT v.id::text AS id, v.viewed_at AS "viewedAt", v.user_id AS "userId", v.username, v.phone_id AS "phoneId", v.phone_name AS "phoneName",
                v.mbno::text AS "memberNo", concat_ws(' ', NULLIF(btrim(m.f_name), ''), NULLIF(btrim(m.m_name), ''), NULLIF(btrim(m.l_name), '')) AS "memberName"
           FROM (SELECT * FROM staff_member_views ${filter} ORDER BY viewed_at DESC, id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}) v
           LEFT JOIN member_master m ON m.mbno = v.mbno
          ORDER BY v.viewed_at DESC, v.id DESC`,
        values,
      ),
      this.db.query(`SELECT count(*)::int AS total FROM staff_member_views ${filter}`, values),
    ]);
    return { rows, total, page, limit, keptDays: HISTORY_DAYS };
  }

  @Cron('0 25 3 * * *', { name: 'staff-view-history-cleanup' })
  async removeOld(): Promise<void> {
    await runAsJob('staff-view-history-cleanup', async () => {
      try {
        await this.db.query(`DELETE FROM staff_member_views WHERE viewed_at < now() - make_interval(days => $1::int)`, [HISTORY_DAYS]);
      } catch (e) {
        this.logger.warn(`Old phone views could not be removed: ${(e as Error).message}`);
      }
    });
  }
}
