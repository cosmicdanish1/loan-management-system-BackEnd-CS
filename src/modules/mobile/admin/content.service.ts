import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MOBILE_DS } from '../mobile.constants';
import { parseOfficeDays } from '../status/office-hours';

/**
 * ES-242: what the society tells members in the app: FAQ, contacts, office timings, Terms and Privacy. Every save is a
 * NEW version and old versions are kept, so it can always be shown which text a member accepted. English only for now.
 */
export const CONTENT_KEYS = ['faq', 'contacts', 'terms', 'privacy'] as const;
export type ContentKey = (typeof CONTENT_KEYS)[number];
export interface OfficeHours { open: string; close: string; days: number[] }

const CONTACT_FIELDS = ['phone', 'altPhone', 'email', 'address', 'website'] as const;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Checks what staff typed and returns exactly what is stored. */
export function contentBody(key: ContentKey, value: unknown): string {
  const text = (v: unknown, max: number, what: string): string => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length > max) throw new BadRequestException(`${what} can be at most ${max} characters`);
    return s;
  };
  if (key === 'terms' || key === 'privacy') {
    const s = text(value, 20000, 'The text');
    if (!s) throw new BadRequestException('Enter the text');
    return s;
  }
  if (key === 'contacts') {
    const o = (value ?? {}) as Record<string, unknown>;
    const kept = Object.fromEntries(CONTACT_FIELDS.map((f) => [f, text(o[f], 300, f)]).filter(([, v]) => v));
    if (!Object.keys(kept).length) throw new BadRequestException('Enter at least one contact detail');
    return JSON.stringify(kept);
  }
  if (!Array.isArray(value) || value.length > 50) throw new BadRequestException('Send at most 50 questions');
  return JSON.stringify(value.map((x: any) => {
    const question = text(x?.question, 200, 'A question');
    const answer = text(x?.answer, 2000, 'An answer');
    if (!question || !answer) throw new BadRequestException('Every question needs an answer, and every answer a question');
    return { question, answer };
  }));
}

export const readBody = (key: string, body: string): unknown => {
  if (key === 'terms' || key === 'privacy') return body;
  try { return JSON.parse(body); } catch { return key === 'faq' ? [] : {}; }
};

@Injectable()
export class ContentService {
  private readonly logger = new Logger(ContentService.name);

  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource) {}

  private async latest(): Promise<Array<{ key: ContentKey; version: number; body: string; updatedBy: string; updatedAt: Date }>> {
    return this.ds.query(
      `SELECT DISTINCT ON (key) key, version, body, updated_by AS "updatedBy", updated_at AS "updatedAt"
         FROM mobile_content WHERE published = true AND language = 'en' ORDER BY key, version DESC`,
    );
  }

  /** Everything the Content tab shows. */
  async all() {
    const [rows, history, settings] = await Promise.all([
      this.latest(),
      this.ds.query(`SELECT key, version, updated_by AS "updatedBy", updated_at AS "updatedAt" FROM mobile_content WHERE language = 'en' ORDER BY key, version DESC`),
      this.ds.query(`SELECT key, value FROM mobile_setting WHERE key IN ('office_open', 'office_close', 'office_days')`),
    ]);
    const s = Object.fromEntries(settings.map((r: any) => [r.key, r.value]));
    return {
      office: { open: s.office_open || '10:00', close: s.office_close || '18:00', days: parseOfficeDays(s.office_days || '1,2,3,4,5,6') },
      documents: CONTENT_KEYS.map((key) => {
        const now = rows.find((r) => r.key === key);
        return {
          key,
          version: now?.version ?? null,
          value: now ? readBody(key, now.body) : null,
          history: history.filter((h: any) => h.key === key).map(({ key: _k, ...h }: any) => h),
        };
      }),
    };
  }

  async version(key: ContentKey, version: number) {
    const [row] = await this.ds.query(`SELECT version, body FROM mobile_content WHERE key = $1 AND language = 'en' AND version = $2`, [key, version]);
    if (!row) throw new NotFoundException('That version is not there');
    return { key, version: row.version as number, value: readBody(key, row.body) };
  }

  async publish(key: ContentKey, value: unknown, staff: string) {
    const body = contentBody(key, value);
    const [now] = await this.ds.query(`SELECT body FROM mobile_content WHERE key = $1 AND language = 'en' AND published = true ORDER BY version DESC LIMIT 1`, [key]);
    // an unchanged save must not make members accept the same terms again
    if (now && now.body === body) throw new BadRequestException('Nothing has changed');
    const [row] = await this.ds.query(
      `INSERT INTO mobile_content (key, language, version, body, published, updated_by)
       SELECT $1::varchar, 'en', COALESCE(MAX(version), 0) + 1, $2, true, $3 FROM mobile_content WHERE key = $1::varchar AND language = 'en'
       RETURNING version`,
      [key, body, staff],
    );
    this.logger.log(`${key} version ${row.version} published by ${staff}`);
    return { key, version: row.version as number };
  }

  async setOffice(o: OfficeHours, staff: string) {
    const days = [...new Set(o.days ?? [])].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort();
    if (!TIME.test(o.open) || !TIME.test(o.close)) throw new BadRequestException('Times look like 10:00');
    if (o.open >= o.close) throw new BadRequestException('Closing time must be after opening time');
    if (!days.length) throw new BadRequestException('Choose at least one working day');
    for (const [key, value] of [['office_open', o.open], ['office_close', o.close], ['office_days', days.join(',')]]) {
      await this.ds.query(
        `INSERT INTO mobile_setting (key, value, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()`,
        [key, value, staff],
      );
    }
    this.logger.log(`Office hours set to ${o.open}-${o.close}, days ${days.join(',')}, by ${staff}`);
    return { open: o.open, close: o.close, days };
  }

  /** Terms or Privacy text for the app. */
  async document(key: string) {
    if (key !== 'terms' && key !== 'privacy') throw new NotFoundException('No such document');
    const row = (await this.latest()).find((r) => r.key === key);
    if (!row) throw new NotFoundException('The society has not published this yet');
    return { key, version: row.version, text: row.body, updatedAt: row.updatedAt };
  }

  /** The documents whose newest version this member has not accepted. */
  async pendingConsent(mbno: string): Promise<{ pending: Array<{ key: 'terms' | 'privacy'; version: number }> }> {
    const [rows, accepted] = await Promise.all([
      this.latest(),
      this.ds.query(`SELECT doc_type, max(doc_version) AS v FROM mobile_consent WHERE mbno = $1 GROUP BY doc_type`, [mbno]),
    ]);
    const has = Object.fromEntries(accepted.map((r: any) => [String(r.doc_type).toLowerCase(), Number(r.v)]));
    return {
      pending: rows
        .filter((r) => (r.key === 'terms' || r.key === 'privacy') && (has[r.key] ?? 0) < r.version)
        .map((r) => ({ key: r.key as 'terms' | 'privacy', version: r.version })),
    };
  }

  async accept(mbno: string, input: { termsVersion?: number; privacyVersion?: number }, ip: string | undefined) {
    const { pending } = await this.pendingConsent(mbno);
    for (const p of pending) {
      const sent = p.key === 'terms' ? input.termsVersion : input.privacyVersion;
      if (sent === undefined) continue;
      if (sent !== p.version) throw new BadRequestException('That is not the newest version. Please read the latest text.');
      await this.ds.query(`INSERT INTO mobile_consent (mbno, doc_type, doc_version, ip) VALUES ($1, $2, $3, $4)`, [mbno, p.key.toUpperCase(), p.version, ip ?? null]);
    }
    return this.pendingConsent(mbno);
  }
}
