import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MOBILE_DS } from '../mobile.constants';
import { officeStateAt, parseOfficeDays } from '../status/office-hours';

/** ES-240: messages the society sends to members. The app reads them with its notices. No SMS and no phone push yet. */
export type AudienceKind = 'ALL' | 'WING' | 'OFFICE' | 'LIST';
export interface Audience { audience: AudienceKind; wing?: string; office?: number; mbnos?: string[] }
export interface BroadcastInput extends Audience { title: string; message: string; type?: string; publishAt?: string }

/** Broadcast ids are moved up in the member's notice list so they never clash with notice board ids. */
export const BROADCAST_ID_BASE = 1_000_000_000;
export const MAX_LIST = 2000;

// $1 kind, $2 wing, $3 office, $4 member numbers; m = member_master
const IN_AUDIENCE = `coalesce(upper(trim(m.isactive)), '') <> 'N' AND (
  $1::text = 'ALL' OR ($1::text = 'WING' AND m.wingno = $2::text) OR ($1::text = 'OFFICE' AND m.officeno = $3::int)
  OR ($1::text = 'LIST' AND m.mbno = ANY($4::numeric[])))`;

@Injectable()
export class BroadcastService implements OnModuleInit {
  private readonly logger = new Logger(BroadcastService.name);
  private readonly dailyLimit: number;

  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource, config: ConfigService) {
    this.dailyLimit = Math.max(1, Number(config.get('MOBILE_BROADCAST_DAILY_LIMIT', 5)) || 5);
  }

  async onModuleInit(): Promise<void> {
    try {
      // same definition as database/migrations/create-mobile-tables.sql
      await this.ds.query(`CREATE TABLE IF NOT EXISTS mobile_broadcast (
        id bigserial PRIMARY KEY, title varchar(200) NOT NULL, body text NOT NULL, audience jsonb NOT NULL DEFAULT '{"type":"all"}'::jsonb,
        channel varchar(20) NOT NULL DEFAULT 'PUSH', scheduled_at timestamptz, status varchar(20) NOT NULL DEFAULT 'DRAFT',
        sent_count integer NOT NULL DEFAULT 0, failed_count integer NOT NULL DEFAULT 0, opened_count integer NOT NULL DEFAULT 0,
        created_by varchar(100), created_at timestamptz NOT NULL DEFAULT now())`);
      await this.ds.query(`CREATE TABLE IF NOT EXISTS mobile_broadcast_seen (
        broadcast_id bigint NOT NULL REFERENCES mobile_broadcast(id), mbno numeric NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (broadcast_id, mbno))`);
    } catch (e) {
      this.logger.error(`Broadcast tables could not be made: ${(e as Error).message}`);
    }
  }

  private params(a: Audience): [AudienceKind, string | null, number | null, string[] | null] {
    const wing = a.audience === 'WING' ? String(a.wing ?? '').trim() : null;
    const office = a.audience === 'OFFICE' ? Number(a.office) : null;
    const mbnos = a.audience === 'LIST' ? [...new Set((a.mbnos ?? []).map((x) => String(x).trim()).filter(Boolean))] : null;
    if (a.audience === 'WING' && !wing) throw new BadRequestException('Choose a wing');
    if (a.audience === 'OFFICE' && !Number.isInteger(a.office)) throw new BadRequestException('Choose an office');
    if (mbnos) {
      if (!mbnos.length) throw new BadRequestException('Enter at least one member number');
      if (mbnos.length > MAX_LIST) throw new BadRequestException(`At most ${MAX_LIST} member numbers in one message`);
      if (mbnos.some((x) => !/^\d{1,18}$/.test(x))) throw new BadRequestException('Member numbers must be digits only');
    }
    return [a.audience, wing, office, mbnos];
  }

  /** Who would receive it: shown before the staff user confirms. */
  async preview(a: Audience) {
    const p = this.params(a);
    const [row] = await this.ds.query(
      `SELECT count(*)::int AS members, count(*) FILTER (WHERE acc.status = 'ACTIVE')::int AS "withApp"
         FROM member_master m LEFT JOIN mobile_account acc ON acc.mbno = m.mbno WHERE ${IN_AUDIENCE}`,
      p,
    );
    const unknown: string[] = p[3]
      ? (await this.ds.query(
          `SELECT x::text AS mbno FROM unnest($1::numeric[]) x WHERE NOT EXISTS (SELECT 1 FROM member_master m WHERE m.mbno = x AND coalesce(upper(trim(m.isactive)), '') <> 'N')`,
          [p[3]],
        )).map((r: any) => r.mbno)
      : [];
    return { members: row.members as number, withApp: row.withApp as number, unknown };
  }

  async send(input: BroadcastInput, staff: string) {
    const title = input.title.trim();
    const message = input.message.trim();
    if (!title || !message) throw new BadRequestException('Enter a title and a message');

    let publishAt: Date | null = null;
    if (input.publishAt) {
      publishAt = new Date(input.publishAt);
      if (Number.isNaN(publishAt.getTime()) || publishAt.getTime() < Date.now()) throw new BadRequestException('Choose a time in the future');
      const s = Object.fromEntries((await this.ds.query(`SELECT key, value FROM mobile_setting`)).map((r: any) => [r.key, r.value]));
      const open = s.office_open || '10:00';
      const close = s.office_close || '18:00';
      const days = parseOfficeDays(s.office_days || '');
      if (!officeStateAt(publishAt, open, close, days.length ? days : [1, 2, 3, 4, 5, 6]).isOpen) {
        throw new BadRequestException(`Schedule it inside office hours (${open} to ${close}, on a working day)`);
      }
    }

    const [{ n }] = await this.ds.query(`SELECT count(*)::int AS n FROM mobile_broadcast WHERE created_at > now() - interval '24 hours'`);
    if (n >= this.dailyLimit) throw new BadRequestException(`Only ${this.dailyLimit} messages can be sent in 24 hours`);

    const to = await this.preview(input);
    if (to.unknown.length) throw new BadRequestException(`Not an active member: ${to.unknown.slice(0, 10).join(', ')}`);
    if (!to.members) throw new BadRequestException('No member matches that choice');

    const [kind, wing, office, mbnos] = this.params(input);
    const audience = { type: kind, wing, office, mbnos, notice: input.type ?? 'info' };
    // channel APP: read by the app with its notices. SMS and PUSH are not sent from here.
    const [row] = await this.ds.query(
      `INSERT INTO mobile_broadcast (title, body, audience, channel, scheduled_at, status, sent_count, created_by)
       VALUES ($1, $2, $3::jsonb, 'APP', coalesce($4::timestamptz, now()), $5, $6, $7) RETURNING id, scheduled_at AS "publishAt"`,
      [title, message, JSON.stringify(audience), publishAt, publishAt ? 'SCHEDULED' : 'SENT', to.members, staff],
    );
    this.logger.log(`Broadcast ${row.id} by ${staff}: ${kind}, ${to.members} members`);
    return { id: Number(row.id), publishAt: row.publishAt, members: to.members, withApp: to.withApp };
  }

  list() {
    return this.ds.query(
      `SELECT b.id::int AS id, b.title, b.body AS message, b.audience->>'notice' AS type, b.audience->>'type' AS audience,
              b.audience->>'wing' AS wing, (b.audience->>'office')::int AS office, b.sent_count AS "members",
              (SELECT count(*)::int FROM mobile_broadcast_seen s WHERE s.broadcast_id = b.id) AS seen,
              b.scheduled_at AS "publishAt", b.created_by AS "createdBy", b.created_at AS "createdAt",
              CASE WHEN b.status = 'CANCELLED' THEN 'CANCELLED' WHEN b.scheduled_at > now() THEN 'SCHEDULED' ELSE 'SENT' END AS status
         FROM mobile_broadcast b ORDER BY b.id DESC LIMIT 100`,
    );
  }

  async cancel(id: number, staff: string) {
    const r = await this.ds.query(`UPDATE mobile_broadcast SET status = 'CANCELLED' WHERE id = $1 AND status <> 'CANCELLED' RETURNING id`, [id]);
    if (!(Array.isArray(r[0]) ? r[0] : r).length) throw new NotFoundException('That message is not there, or is already withdrawn');
    this.logger.log(`Broadcast ${id} withdrawn by ${staff}`);
    return { id, status: 'CANCELLED' };
  }

  async options() {
    const [wings, offices] = await Promise.all([
      this.ds.query(`SELECT trim(wingno) AS wing, max(wingname) AS name FROM wing_master WHERE trim(coalesce(wingno, '')) <> '' GROUP BY 1 ORDER BY 1`),
      this.ds.query(`SELECT officeno AS office, max(office_name) AS name FROM office_master WHERE officeno IS NOT NULL GROUP BY 1 ORDER BY 2`),
    ]);
    return { wings, offices, dailyLimit: this.dailyLimit };
  }

  /** The member's messages, newest first; each one handed out is counted once as seen. */
  async forMember(mbno: string): Promise<Array<{ id: number; title: string; message: string; type: string; created_at: Date }>> {
    const rows: any[] = await this.ds.query(
      `SELECT b.id::int AS id, b.title, b.body AS message, coalesce(b.audience->>'notice', 'info') AS type, b.scheduled_at AS created_at
         FROM mobile_broadcast b JOIN member_master m ON m.mbno = $1::numeric
        WHERE b.channel = 'APP' AND b.status IN ('SENT', 'SCHEDULED') AND b.scheduled_at <= now()
          AND (b.audience->>'type' = 'ALL'
               OR (b.audience->>'type' = 'WING' AND m.wingno = b.audience->>'wing')
               OR (b.audience->>'type' = 'OFFICE' AND m.officeno = (b.audience->>'office')::int)
               OR (b.audience->>'type' = 'LIST' AND b.audience->'mbnos' ? m.mbno::bigint::text))
        ORDER BY b.scheduled_at DESC LIMIT 20`,
      [mbno],
    );
    if (rows.length) {
      await this.ds.query(
        `INSERT INTO mobile_broadcast_seen (broadcast_id, mbno) SELECT x, $2::numeric FROM unnest($1::bigint[]) x ON CONFLICT DO NOTHING`,
        [rows.map((r) => r.id), mbno],
      );
    }
    return rows.map((r) => ({ ...r, id: BROADCAST_ID_BASE + r.id }));
  }
}
