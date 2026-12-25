import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MOBILE_DS } from '../mobile.constants';

/**
 * ES-238: how far the member app has spread and whether it works. Read-only, from what the server already records.
 * "Active" means the member signed in, stayed signed in or did something that is written to the audit trail.
 * Store installs are not known here; registered phones are the closest figure. SMS OTP is not in use.
 */
const USED = `result = 'OK' AND mbno IS NOT NULL AND event IN ('LOGIN', 'REFRESH', 'ACTIVATION_COMPLETE', 'STATEMENT_PDF', 'STEP_UP', 'MPIN_CHANGE')`;
const MEMBER = `coalesce(upper(trim(m.isactive)), '') <> 'N'`;

export const percent = (part: number, whole: number): number | null => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : null);

@Injectable()
export class DashboardService {
  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource) {}

  private adoption(column: 'wing' | 'office') {
    const [code, table, key, name] = column === 'wing'
      ? ['trim(m.wingno)', 'wing_master', 'trim(wingno)', 'wingname']
      : ['m.officeno::text', 'office_master', 'officeno::text', 'office_name'];
    return this.ds.query(
      `SELECT coalesce(n.name, nullif(${code}, ''), '') AS name, count(*)::int AS members,
              count(*) FILTER (WHERE a.status = 'ACTIVE')::int AS activated
         FROM member_master m
         LEFT JOIN mobile_account a ON a.mbno = m.mbno
         LEFT JOIN (SELECT ${key} AS code, max(${name}) AS name FROM ${table} GROUP BY 1) n ON n.code = ${code}
        WHERE ${MEMBER} GROUP BY 1 ORDER BY 3 DESC, 2 DESC, 1`,
    );
  }

  async summary() {
    const [[totals], [active], daily, versions, events, wings, offices] = await Promise.all([
      this.ds.query(
        `SELECT (SELECT count(*)::int FROM member_master m WHERE ${MEMBER}) AS members,
                (SELECT count(*)::int FROM mobile_account WHERE status = 'ACTIVE') AS activated,
                (SELECT count(*)::int FROM mobile_account WHERE status IN ('LOCKED', 'BLOCKED')) AS "lockedOrBlocked",
                (SELECT count(*)::int FROM mobile_device WHERE revoked = false) AS phones,
                (SELECT count(*)::int FROM mobile_activation_request WHERE status IN ('NEW', 'CALLED_BACK')) AS "activationRequests",
                (SELECT count(*)::int FROM mobile_request WHERE status = 'NEW') AS "memberRequests"`,
      ),
      this.ds.query(
        `SELECT count(DISTINCT mbno) FILTER (WHERE at > now() - interval '1 day')::int AS day,
                count(DISTINCT mbno) FILTER (WHERE at > now() - interval '7 days')::int AS week,
                count(DISTINCT mbno)::int AS month
           FROM mobile_audit_log WHERE at > now() - interval '30 days' AND ${USED}`,
      ),
      this.ds.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS date, count(DISTINCT l.mbno)::int AS members
           FROM generate_series((now() AT TIME ZONE 'Asia/Kolkata')::date - 13, (now() AT TIME ZONE 'Asia/Kolkata')::date, interval '1 day') d
           LEFT JOIN mobile_audit_log l ON l.at > now() - interval '16 days' AND (l.at AT TIME ZONE 'Asia/Kolkata')::date = d::date AND ${USED}
          GROUP BY d ORDER BY d`,
      ),
      this.ds.query(
        `SELECT coalesce(nullif(platform, ''), 'unknown') AS platform, coalesce(nullif(app_version, ''), 'unknown') AS version, count(*)::int AS phones
           FROM mobile_device WHERE revoked = false GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2`,
      ),
      this.ds.query(
        `SELECT event, count(*) FILTER (WHERE result = 'OK')::int AS ok, count(*) FILTER (WHERE result = 'FAIL')::int AS failed,
                count(*) FILTER (WHERE status_code >= 500)::int AS "serverErrors"
           FROM mobile_audit_log WHERE at > now() - interval '30 days' AND left(event, 6) <> 'STAFF_' AND result IN ('OK', 'FAIL')
            AND event NOT IN ('ACTIVATION_CODE_ISSUED', 'APPCODE_STAFF_VERIFY', 'ACTIVATION_REQUEST_APPROVED', 'ACTIVATION_REQUEST_CALLBACK', 'ACTIVATION_REQUEST_REJECTED')
          GROUP BY event ORDER BY 3 DESC, 2 DESC, 1`,
      ),
      this.adoption('wing'),
      this.adoption('office'),
    ]);
    const code = events.find((e: any) => e.event === 'ACTIVATE') ?? { ok: 0, failed: 0 };
    return {
      totals: { ...totals, adoptionPercent: percent(totals.activated, totals.members) },
      active,
      daily,
      versions,
      events,
      activationCode: { ok: code.ok, failed: code.failed, successPercent: percent(code.ok, code.ok + code.failed) },
      wings,
      offices,
    };
  }
}
