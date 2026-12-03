// Society Calendar (ES-745): a read-only calendar of holidays and society events. It never changes a due date,
// a penalty, Day-End or any posting; it only informs. One table, created by the migration and again at start-up
// (several installs have a migrations table that is out of step), both from the same statements below.

export const EVENT_TYPES = ['HOLIDAY', 'DIVIDEND', 'MEETING', 'AUDIT', 'CAMP', 'OTHER'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const AUDIENCES = ['STAFF', 'LOAN_MEMBERS', 'EVERYONE'] as const;
export type Audience = (typeof AUDIENCES)[number];

/** Days before the start on which the reminder is shown. */
export const REMIND_OPTIONS = [30, 15, 7, 3, 1] as const;

export const SOCIETY_CALENDAR_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "society_events" (
      "id"             SERIAL PRIMARY KEY,
      "title"          varchar(200) NOT NULL,
      "start_date"     date         NOT NULL,
      "end_date"       date         NOT NULL,
      "event_type"     varchar(20)  NOT NULL DEFAULT 'OTHER',
      "member_message" text,
      "internal_note"  text,
      "audience"       varchar(20)  NOT NULL DEFAULT 'EVERYONE',
      "remind_days"    integer[]    NOT NULL DEFAULT '{}',
      "created_by"     varchar(100) NOT NULL,
      "created_at"     timestamptz  NOT NULL DEFAULT now(),
      "updated_at"     timestamptz  NOT NULL DEFAULT now(),
      CONSTRAINT "chk_society_events_dates" CHECK ("end_date" >= "start_date")
   )`,
  `CREATE INDEX IF NOT EXISTS "idx_society_events_dates" ON "society_events" ("start_date", "end_date")`,
];

/** Today in India, so an event never moves a day because the database server runs in another time zone. */
export const TODAY_SQL = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

/** The columns a reader gets. The internal note is only ever selected for staff. */
export const eventColumns = (withInternal: boolean) => `
  e.id, e.title,
  to_char(e.start_date, 'YYYY-MM-DD') AS start_date, to_char(e.end_date, 'YYYY-MM-DD') AS end_date,
  e.event_type, e.member_message, ${withInternal ? 'e.internal_note, e.created_by,' : ''} e.audience, e.remind_days,
  (e.start_date - ${TODAY_SQL}) AS days_left, (e.end_date - ${TODAY_SQL}) AS days_to_end`;

/**
 * One event as the screens and the phone see it.
 *  - daysLeft: days until it starts (0 = starts today); ongoing: it started and has not ended.
 *  - reminding: the event is inside the reminder window staff chose (30/15/7/3/1 days before), or is running now.
 *    Nothing is sent from here; the widget and the app read this flag.
 */
export function toCalendarEvent(r: any, withInternal: boolean) {
  const daysLeft = Number(r.days_left);
  const daysToEnd = Number(r.days_to_end);
  const remind: number[] = Array.isArray(r.remind_days) ? r.remind_days.map(Number) : [];
  const ongoing = daysLeft <= 0 && daysToEnd >= 0;
  const reminding = daysToEnd >= 0 && remind.length > 0 && daysLeft <= Math.max(...remind);
  const out: Record<string, unknown> = {
    id: Number(r.id),
    title: r.title,
    startDate: r.start_date,
    endDate: r.end_date,
    type: r.event_type,
    message: r.member_message ?? '',
    daysLeft: Math.max(daysLeft, 0),
    ongoing,
    past: daysToEnd < 0,
    reminding,
  };
  if (withInternal) {
    out.internalNote = r.internal_note ?? '';
    out.audience = r.audience;
    out.remindDays = remind;
    out.createdBy = r.created_by;
  }
  return out;
}
