import { BadRequestException, ForbiddenException } from '@nestjs/common';

/**
 * ES-800: one place that decides whether a member may take a loan or stand surety, so Application, Sanction,
 * Disbursement (Pass) and Change Surety can not drift apart.
 *
 *  - BORROWER inactive  -> allowed; the member is switched to active when the loan is paid out (logged in member_status_log).
 *  - BORROWER retired   -> refused (code MEMBER_RETIRED) unless an administrator / Pass-authority user overrides it with a
 *                          reason at Application. The override is stored on the case so Sanction and Disbursement do not ask again.
 *  - SURETY inactive or retired -> always refused, no override.
 *
 * "Retired" is member_master.flg_retire = 'Y'. "Active" is member_master.isactive = 'Y'.
 * `db` is a DataSource or a QueryRunner (anything with query()).
 */
type Db = { query: (sql: string, params?: any[]) => Promise<any> };

export interface MemberStatus { exists: boolean; active: boolean; retired: boolean; name: string }

export const MEMBER_RETIRED_CODE = 'MEMBER_RETIRED';

let overrideColumnsReady = false;
export async function ensureRetireOverrideColumns(db: Db): Promise<void> {
    if (overrideColumnsReady) return;
    await db.query(`ALTER TABLE loan_pending ADD COLUMN IF NOT EXISTS retire_override_reason varchar(200), ADD COLUMN IF NOT EXISTS retire_override_by varchar(100)`);
    overrideColumnsReady = true;
}
/** test hook */
export function resetRetireOverrideColumnsFlag(): void { overrideColumnsReady = false; }

export async function getMemberStatus(db: Db, memberNo: string | number): Promise<MemberStatus> {
    const rows = await db.query(
        `SELECT isactive, flg_retire, TRIM(COALESCE(f_name,'') || ' ' || COALESCE(l_name,'')) AS name
           FROM member_master WHERE mbno::text = $1 LIMIT 1`,
        [String(memberNo).trim().replace(/^0+(?=\d)/, '')],
    );
    if (!rows || rows.length === 0) return { exists: false, active: false, retired: false, name: '' };
    const r = rows[0];
    return {
        exists: true,
        active: String(r.isactive ?? '').trim().toUpperCase() === 'Y',
        retired: String(r.flg_retire ?? '').trim().toUpperCase() === 'Y',
        name: String(r.name ?? '').trim(),
    };
}

/** A surety must exist, be active and not be retired. Returns null when fine, otherwise the reason. */
export function suretyProblem(memberNo: string | number, m: MemberStatus): string | null {
    const label = `Member ${memberNo}${m.name ? ` (${m.name})` : ''}`;
    if (!m.exists) return `Member ${memberNo} not found`;
    if (!m.active) return `${label} is not active`;
    if (m.retired) return `${label} is retired and cannot stand surety`;
    return null;
}

export function retiredBorrowerError(memberNo: string | number, name: string): BadRequestException {
    return new BadRequestException({
        statusCode: 400,
        code: MEMBER_RETIRED_CODE,
        overridable: true,
        message: `Member ${memberNo}${name ? ` (${name})` : ''} is retired, so a loan cannot be given. ` +
            `An administrator or a user with Transaction Auth can override this with a reason.`,
    });
}

/** Administrator, or a user whose Transaction Auth (usermaster.pass_transaction_flag) is on. Read from the database each time. */
export async function canOverrideRetired(db: Db, user: { id?: number | string; role?: string } | undefined | null): Promise<boolean> {
    if (!user || user.id === undefined || user.id === null) return false;
    const rows = await db.query(`SELECT pass_transaction_flag, userlevelid FROM usermaster WHERE userid = $1`, [user.id]);
    if (!rows || rows.length === 0) return false;
    if (String(rows[0].pass_transaction_flag ?? '').trim().toUpperCase() === 'Y') return true;
    return String(user.role ?? '').trim().toLowerCase() === 'administrator';
}

export function validateOverrideReason(raw: unknown): string {
    const reason = String(raw ?? '').trim();
    if (reason.length < 3) throw new BadRequestException('A reason (at least 3 characters) is required to override a retired member.');
    return reason.slice(0, 200);
}

export async function assertMayOverrideRetired(db: Db, user: any): Promise<void> {
    if (!(await canOverrideRetired(db, user))) {
        throw new ForbiddenException({
            statusCode: 403,
            code: 'RETIRED_OVERRIDE_NOT_ALLOWED',
            message: 'Only an administrator or a user with Transaction Auth can give a loan to a retired member.',
        });
    }
}

/**
 * Re-check of a saved case (used at Sanction and at Disbursement): the borrower must not be retired unless the case carries an
 * override, and both sureties must be active and not retired. Does nothing for an unknown case.
 */
export async function assertCaseMembersUsable(db: Db, caseNo: string): Promise<void> {
    await ensureRetireOverrideColumns(db);
    const rows = await db.query(
        `SELECT mbno, g1mbno, g2mbno, retire_override_reason FROM loan_pending WHERE loancaseno::text = $1 LIMIT 1`,
        [String(caseNo)],
    );
    if (!rows || rows.length === 0) return;
    const c = rows[0];
    const borrower = await getMemberStatus(db, c.mbno);
    if (borrower.exists && borrower.retired && !String(c.retire_override_reason ?? '').trim()) {
        throw retiredBorrowerError(c.mbno, borrower.name);
    }
    for (const [label, no] of [['Surety 1', c.g1mbno], ['Surety 2', c.g2mbno]] as const) {
        const n = String(no ?? '').trim();
        if (n === '' || /^0+$/.test(n)) continue;
        const problem = suretyProblem(n, await getMemberStatus(db, n));
        if (problem) throw new BadRequestException(`${label}: ${problem}`);
    }
}

/** Disbursement: an inactive borrower becomes active (the loan makes the member active again). Logged. Returns true when changed. */
export async function activateBorrowerIfInactive(db: Db, memberNo: string | number, caseNo: string, actor: string): Promise<boolean> {
    const status = await getMemberStatus(db, memberNo);
    if (!status.exists || status.active) return false;
    await db.query(`UPDATE member_master SET isactive = 'Y' WHERE mbno::text = $1`, [String(memberNo).trim().replace(/^0+(?=\d)/, '')]);
    await db.query(
        `INSERT INTO member_status_log (mbno, action, reason, forced, done_by)
         VALUES ($1, 'REACTIVATE', $2, false, $3)`,
        [String(memberNo).trim(), `Activated automatically: loan case ${caseNo} was paid out`, String(actor || 'system').slice(0, 100)],
    );
    return true;
}
