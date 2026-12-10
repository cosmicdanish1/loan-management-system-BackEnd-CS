import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  AUDIENCES, Audience, EVENT_TYPES, EventType, REMIND_OPTIONS, SOCIETY_CALENDAR_DDL, TODAY_SQL,
  eventColumns, toCalendarEvent,
} from './society-calendar.schema';

export interface EventInput {
  title?: unknown; startDate?: unknown; endDate?: unknown; type?: unknown;
  message?: unknown; internalNote?: unknown; audience?: unknown; remindDays?: unknown;
}

/** ES-926: a real calendar day only. Date.parse('2026-02-30') is valid in V8 (it rolls over), so the day is rebuilt and compared. */
export const isDate = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
};

/** Staff side of the Society Calendar. Staff see Staff-only and Everyone events; the manage list shows all of them. */
@Injectable()
export class SocietyCalendarService implements OnModuleInit {
  private readonly logger = new Logger(SocietyCalendarService.name);

  constructor(private readonly ds: DataSource) {}

  async onModuleInit() {
    try {
      for (const sql of SOCIETY_CALENDAR_DDL) await this.ds.query(sql);
      // The phone reads the calendar only while this switch is on. Seeded ON once; the Control Center can turn it off.
      await this.ds.query(
        `INSERT INTO mobile_feature_flag (key, enabled, description) VALUES ('calendar', true, 'Society calendar: holidays and upcoming events') ON CONFLICT (key) DO NOTHING`,
      ).catch(() => undefined); // no mobile tables on this install: nothing to switch
    } catch (e: any) {
      this.logger.warn(`Could not prepare society_events: ${e.message}`);
    }
  }

  /** Staff see Staff-only and Everyone events. An administrator asking for `all` also sees Loan-members-only ones. */
  private filter(all: boolean) { return all ? 'TRUE' : `e.audience IN ('STAFF','EVERYONE')`; }

  /** Events starting within the next `days` days, plus ones still running. */
  async upcoming(days: number, all = false) {
    const n = Math.min(Math.max(Math.trunc(days) || 15, 1), 366);
    const rows = await this.ds.query(
      `SELECT ${eventColumns(true)} FROM society_events e
        WHERE ${this.filter(all)} AND e.end_date >= ${TODAY_SQL} AND e.start_date <= ${TODAY_SQL} + $1::int
        ORDER BY e.start_date, e.id`,
      [n],
    );
    return rows.map((r: any) => toCalendarEvent(r, true));
  }

  /** Everything that touches the given month. */
  async month(year: number, month: number, all = false) {
    this.assertYearMonth(year, month);
    const rows = await this.ds.query(
      `SELECT ${eventColumns(true)} FROM society_events e
        WHERE ${this.filter(all)}
          AND e.start_date <= (make_date($1, $2, 1) + interval '1 month - 1 day')::date AND e.end_date >= make_date($1, $2, 1)
        ORDER BY e.start_date, e.id`,
      [year, month],
    );
    return rows.map((r: any) => toCalendarEvent(r, true));
  }

  async holidays(year: number, all = false) {
    this.assertYearMonth(year, 1);
    const rows = await this.ds.query(
      `SELECT ${eventColumns(true)} FROM society_events e
        WHERE ${this.filter(all)} AND e.event_type = 'HOLIDAY'
          AND e.start_date <= make_date($1, 12, 31) AND e.end_date >= make_date($1, 1, 1)
        ORDER BY e.start_date, e.id`,
      [year],
    );
    return rows.map((r: any) => toCalendarEvent(r, true));
  }

  /** Managers: every event of every audience in the year, for the entry window. */
  async manage(year: number) {
    this.assertYearMonth(year, 1);
    const rows = await this.ds.query(
      `SELECT ${eventColumns(true)} FROM society_events e
        WHERE e.start_date <= make_date($1, 12, 31) AND e.end_date >= make_date($1, 1, 1)
        ORDER BY e.start_date, e.id`,
      [year],
    );
    return rows.map((r: any) => toCalendarEvent(r, true));
  }

  private assertYearMonth(year: number, month: number) {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new BadRequestException('year must be a four-digit year');
    if (!Number.isInteger(month) || month < 1 || month > 12) throw new BadRequestException('month must be 1 to 12');
  }

  /** Checks a body and returns clean values, so a bad body is a 400 and never a database error. */
  private clean(b: EventInput) {
    const title = typeof b?.title === 'string' ? b.title.trim() : '';
    if (!title) throw new BadRequestException('title is required');
    if (title.length > 200) throw new BadRequestException('title can be at most 200 characters');
    if (!isDate(b.startDate)) throw new BadRequestException('startDate must be YYYY-MM-DD');
    const endDate = b.endDate == null || b.endDate === '' ? b.startDate : b.endDate;
    if (!isDate(endDate)) throw new BadRequestException('endDate must be YYYY-MM-DD');
    if (endDate < b.startDate) throw new BadRequestException('endDate cannot be before startDate');
    const type = (b.type ?? 'OTHER') as EventType;
    if (!EVENT_TYPES.includes(type)) throw new BadRequestException(`type must be one of: ${EVENT_TYPES.join(', ')}`);
    const audience = (b.audience ?? 'EVERYONE') as Audience;
    if (!AUDIENCES.includes(audience)) throw new BadRequestException(`audience must be one of: ${AUDIENCES.join(', ')}`);
    const text = (v: unknown, name: string) => {
      if (v == null || v === '') return null;
      if (typeof v !== 'string') throw new BadRequestException(`${name} must be text`);
      if (v.length > 2000) throw new BadRequestException(`${name} can be at most 2000 characters`);
      return v.trim() || null;
    };
    const remindRaw = b.remindDays ?? [];
    if (!Array.isArray(remindRaw) || remindRaw.some((d) => !(REMIND_OPTIONS as readonly number[]).includes(Number(d)))) {
      throw new BadRequestException(`remindDays can only contain: ${REMIND_OPTIONS.join(', ')}`);
    }
    const remindDays = [...new Set(remindRaw.map(Number))].sort((a, c) => c - a);
    return { title, startDate: b.startDate, endDate, type, audience, remindDays, message: text(b.message, 'message'), internalNote: text(b.internalNote, 'internalNote') };
  }

  private async one(id: number) {
    const rows = await this.ds.query(`SELECT ${eventColumns(true)} FROM society_events e WHERE e.id = $1`, [id]);
    if (!rows.length) throw new NotFoundException(`Event ${id} not found`);
    return toCalendarEvent(rows[0], true);
  }

  async create(b: EventInput, user: string) {
    const v = this.clean(b);
    const rows = await this.ds.query(
      `INSERT INTO society_events (title, start_date, end_date, event_type, member_message, internal_note, audience, remind_days, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::int[], $9) RETURNING id`,
      [v.title, v.startDate, v.endDate, v.type, v.message, v.internalNote, v.audience, v.remindDays, user.slice(0, 100)],
    );
    return this.one(rows[0].id);
  }

  async update(id: number, b: EventInput) {
    const v = this.clean(b);
    const rows = await this.ds.query(
      `UPDATE society_events SET title=$2, start_date=$3, end_date=$4, event_type=$5, member_message=$6, internal_note=$7,
              audience=$8, remind_days=$9::int[], updated_at=now() WHERE id=$1 RETURNING id`,
      [id, v.title, v.startDate, v.endDate, v.type, v.message, v.internalNote, v.audience, v.remindDays],
    );
    if (!rows.length) throw new NotFoundException(`Event ${id} not found`);
    return this.one(id);
  }

  async remove(id: number) {
    const result = await this.ds.query(`DELETE FROM society_events WHERE id = $1 RETURNING id`, [id]);
    // ES-764: for DELETE ... RETURNING the pg driver answers [deletedRows, count], so result.length was always 2 and an unknown id never gave 404
    const rows = Array.isArray(result?.[0]) ? result[0] : result;
    if (!rows.length) throw new NotFoundException(`Event ${id} not found`);
  }
}
