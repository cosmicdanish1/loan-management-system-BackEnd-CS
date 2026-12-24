import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import * as crypto from 'crypto';
import { DataSource } from 'typeorm';
import { runAsJob } from '../../common/logging/job-context';
import { AuthService } from '../auth/auth.service';
import { PHONE_LONGEST_SECONDS, PHONE_UNUSED_SECONDS, StaffPhone } from '../auth/staff-phone';
import { formatCode, newActivationCode, normalizeCode, sha256 } from '../mobile/access/mobile-crypto';

export const CODE_MINUTES = 10;
/** Wrong codes from one address before it has to wait. */
export const MAX_WRONG_PER_ADDRESS = 5;
export const WAIT_MS = 15 * 60_000;
/** Wrong codes from anywhere while a code is open, before that code is cancelled. */
export const MAX_WRONG_PER_CODE = 20;

const refuse = (code: string, message: string) => new ForbiddenException({ statusCode: 403, code, message });

/** ES-1248: which staff phones may talk to this server. Only hashes of codes and phone secrets are stored. */
@Injectable()
export class StaffPhoneService implements OnModuleInit {
  private readonly logger = new Logger(StaffPhoneService.name);
  private readonly wrong = new Map<string, number[]>();

  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.db.query(`CREATE TABLE IF NOT EXISTS staff_phones (
        id serial PRIMARY KEY,
        user_id integer NOT NULL,
        name varchar(60) NOT NULL,
        secret_hash varchar(64) NOT NULL UNIQUE,
        app_version varchar(20),
        approved_by varchar(100) NOT NULL,
        approved_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        blocked_at timestamptz,
        blocked_by varchar(100)
      )`);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_staff_phones_user ON staff_phones (user_id)`);
      await this.db.query(`CREATE TABLE IF NOT EXISTS staff_phone_codes (
        code_hash varchar(64) PRIMARY KEY,
        user_id integer NOT NULL,
        created_by varchar(100) NOT NULL,
        expires_at timestamptz NOT NULL,
        wrong_tries integer NOT NULL DEFAULT 0
      )`);
    } catch (e) {
      this.logger.error(`Staff phone tables could not be made: ${(e as Error).message}`); // the desktop must still start
    }
  }

  /** The code is short, so its hash is keyed: a copy of the database is not enough to work it out. */
  private codeHash(code: string): string {
    return crypto.createHmac('sha256', `staff-phone-code:${this.config.get('JWT_SECRET')}`).update(normalizeCode(code)).digest('hex');
  }

  // ------------------------------------------------------------ administrator, desktop port

  async createCode(userId: number, by: string) {
    const [user] = await this.db.query(`SELECT userid, susername, userlevelid, enable_disable FROM usermaster WHERE userid = $1`, [userId]);
    if (!user) throw new NotFoundException('User not found');
    if (user.enable_disable !== 'E') throw new BadRequestException('This user is disabled. Enable the user first.');
    const allowed = await this.auth.getAllowedActions(user.userid, Number(user.userlevelid));
    const code = newActivationCode();
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000);
    // one open code per person: a new one replaces the last
    await this.db.query(`DELETE FROM staff_phone_codes WHERE user_id = $1 OR expires_at < now()`, [userId]);
    await this.db.query(`INSERT INTO staff_phone_codes (code_hash, user_id, created_by, expires_at) VALUES ($1, $2, $3, $4)`, [this.codeHash(code), userId, by, expiresAt]);
    return {
      code: formatCode(code),
      expiresAt,
      userId: Number(user.userid),
      username: user.susername,
      /** false: the phone can be approved, but the person cannot use the app until they get the "Staff Mobile App" right */
      hasRight: allowed === null || allowed.includes('STAFF_MOBILE_APP'),
    };
  }

  users() {
    return this.db.query(`SELECT userid AS id, susername AS username FROM usermaster WHERE enable_disable = 'E' ORDER BY lower(susername)`);
  }

  list() {
    return this.db.query(`SELECT p.id, p.user_id AS "userId", u.susername AS "username", p.name, p.app_version AS "appVersion",
        p.approved_by AS "approvedBy", p.approved_at AS "approvedAt", p.last_used_at AS "lastUsedAt", p.blocked_at AS "blockedAt", p.blocked_by AS "blockedBy"
      FROM staff_phones p JOIN usermaster u ON u.userid = p.user_id ORDER BY p.approved_at DESC`);
  }

  async block(id: number, by: string) {
    return this.change(`UPDATE staff_phones SET blocked_at = COALESCE(blocked_at, now()), blocked_by = COALESCE(blocked_by, $2) WHERE id = $1`, [id, by]);
  }
  async remove(id: number) {
    return this.change(`DELETE FROM staff_phones WHERE id = $1`, [id]);
  }
  private async change(sql: string, params: unknown[]): Promise<{ id: number; name: string; userId: number }> {
    const rows = await this.db.query(`WITH changed AS (${sql} RETURNING id, name, user_id) SELECT id, name, user_id AS "userId" FROM changed`, params);
    if (!rows.length) throw new NotFoundException('Phone not found');
    return rows[0];
  }

  // ------------------------------------------------------------ phone, https port

  async pair(code: string, phoneName: string, appVersion: string, address: string) {
    const recent = (this.wrong.get(address) ?? []).filter((t) => t > Date.now() - WAIT_MS);
    if (recent.length >= MAX_WRONG_PER_ADDRESS) {
      throw new HttpException({ statusCode: 429, code: 'TOO_MANY_REQUESTS', message: 'Too many wrong codes. Try again in 15 minutes.' }, 429);
    }
    // counted before the check, so tries sent at the same moment cannot slip past the limit
    recent.push(Date.now());
    this.wrong.set(address, recent);
    if (this.wrong.size > 1000) for (const [a, t] of this.wrong) if (t[t.length - 1] < Date.now() - WAIT_MS) this.wrong.delete(a);

    const secret = crypto.randomBytes(32).toString('base64url');
    // one statement: the code is used up and the phone approved together, and only one of two simultaneous tries can win
    const rows = await this.db.query(
      `WITH used AS (
         DELETE FROM staff_phone_codes c USING usermaster u
          WHERE c.code_hash = $1 AND c.expires_at > now() AND c.wrong_tries < $5 AND u.userid = c.user_id AND u.enable_disable = 'E'
         RETURNING c.user_id, c.created_by)
       INSERT INTO staff_phones (user_id, name, secret_hash, app_version, approved_by)
       SELECT user_id, $2, $3, $4, created_by FROM used
       RETURNING id, user_id AS "userId", approved_by AS "approvedBy"`,
      [this.codeHash(code), phoneName, sha256(secret), appVersion, MAX_WRONG_PER_CODE],
    );
    if (!rows.length) {
      await this.db.query(`UPDATE staff_phone_codes SET wrong_tries = wrong_tries + 1 WHERE expires_at > now()`);
      throw new BadRequestException({ statusCode: 400, code: 'PAIR_CODE_INVALID', message: 'This code is wrong, was already used or is too old. Ask an administrator for a new one.' });
    }
    this.wrong.delete(address);
    return { phoneId: Number(rows[0].id), phoneSecret: secret, userId: Number(rows[0].userId), approvedBy: rows[0].approvedBy as string };
  }

  /** Who this phone is, or a refusal. A database problem is a 503, never a 403: the app forgets its approval on a 403. */
  async identify(secret: unknown, appVersion: unknown): Promise<StaffPhone> {
    const unknown = () => refuse('PHONE_NOT_APPROVED', 'This phone is not approved. Ask an administrator for a phone code.');
    if (typeof secret !== 'string' || !/^[\w-]{43}$/.test(secret)) throw unknown();
    const version = typeof appVersion === 'string' && /^[\w.+-]{1,20}$/.test(appVersion) ? appVersion : null;
    let row: any;
    try {
      [row] = await this.db.query(
        `SELECT p.id, p.user_id, p.name, p.blocked_at, u.susername,
                (p.last_used_at IS NULL OR p.last_used_at < now() - interval '1 minute' OR p.app_version IS DISTINCT FROM COALESCE($2, p.app_version)) AS stale
           FROM staff_phones p JOIN usermaster u ON u.userid = p.user_id WHERE p.secret_hash = $1`,
        [sha256(secret), version],
      );
    } catch (e) {
      this.logger.error(`Phone could not be checked: ${(e as Error).message}`);
      throw new ServiceUnavailableException('The phone could not be checked right now. Please try again.');
    }
    if (!row) throw unknown();
    if (row.blocked_at) throw refuse('PHONE_BLOCKED', 'This phone was blocked by an administrator.');
    if (row.stale) {
      this.db.query(`UPDATE staff_phones SET last_used_at = now(), app_version = COALESCE($2, app_version) WHERE id = $1`, [row.id, version])
        .catch((e: Error) => this.logger.warn(`Last use of phone ${row.id} not saved: ${e.message}`));
    }
    return { id: Number(row.id), userId: Number(row.user_id), username: String(row.susername), name: String(row.name) };
  }

  /**
   * ES-1250: closes login records of phones whose session has ended without a sign-out: blocked or removed, not used for 7 days,
   * 30 days old, or ended by a changed password, a forced sign-out or a disabled user.
   */
  @Cron('30 */5 * * * *')
  closeEndedSessions(): Promise<void> {
    return runAsJob('staff-phone-sessions', async () => {
      const now = new Date();
      const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
      await this.db.query(
        `UPDATE logintime l SET logout_time = $2, logout_at = $1
          WHERE l.phone_id IS NOT NULL AND l.logout_time = ''
            AND (l.login_date < $3
              OR NOT EXISTS (SELECT 1 FROM staff_phones p WHERE p.id = l.phone_id AND p.blocked_at IS NULL AND COALESCE(p.last_used_at, p.approved_at) > $4)
              OR EXISTS (SELECT 1 FROM usermaster u WHERE u.userid = l.userid AND (u.enable_disable <> 'E' OR u.force_logout_at > l.login_date)))`,
        [now, now.toTimeString().slice(0, 8), ago(PHONE_LONGEST_SECONDS), ago(PHONE_UNUSED_SECONDS)],
      );
    }).catch((e: Error) => this.logger.warn(`Ended phone sessions not closed: ${e.message}`));
  }
}
