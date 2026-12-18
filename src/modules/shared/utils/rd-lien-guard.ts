import { BadRequestException } from '@nestjs/common';
import { RD_RULE_DEFAULTS } from '../../rd/rd-business-rules';

/** Anything with a query() method: a DataSource or a QueryRunner. */
type Runner = { query: (sql: string, params?: any[]) => Promise<any> };

/**
 * ES-1105: RD/CD (head L1004) that secures a Loan Against RD, plus the minimum balance left over, can not be moved out
 * by a Journal Transfer or a Member Balance Transfer. The RD/CD Withdrawal window already refuses it
 * (rd-balance-events.service.ts recordWithdrawal); the two transfer windows did not.
 * A member with no active lien is not touched here (the plain "not below zero" check of ES-867 still applies).
 */
export async function readRdMinBalance(runner: Runner): Promise<number> {
    try {
        const rows = await runner.query(`SELECT value FROM system_configs WHERE key = 'RULE_RD_MIN_BALANCE_AFTER_WITHDRAWAL' AND "isActive" = true LIMIT 1`);
        const n = Number(rows?.[0]?.value);
        if (rows?.[0]?.value !== undefined && rows?.[0]?.value !== null && rows?.[0]?.value !== '' && Number.isFinite(n)) return n;
    } catch { /* use the default below */ }
    return RD_RULE_DEFAULTS.RULE_RD_MIN_BALANCE_AFTER_WITHDRAWAL;
}

/** Active lien total per member (whole-number text key). Members without a lien are not in the map. */
export async function activeLienByMember(runner: Runner, mbnos: Array<string | number>): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const keys = [...new Set(mbnos.map((m) => String(m).trim()).filter(Boolean))];
    if (keys.length === 0) return out;
    const rows = await runner.query(
        `SELECT mbno::text AS mbno, COALESCE(SUM(lien_amount), 0)::float AS locked FROM rd_lien WHERE status = 'ACTIVE' AND mbno::text = ANY($1) GROUP BY mbno`,
        [keys],
    );
    for (const r of rows || []) if (Number(r.locked) > 0) out.set(String(r.mbno), Number(r.locked));
    return out;
}

/** What may still be taken out of this RD/CD balance while the lien and the minimum balance stay covered (balance when no lien). */
export function freeRdAmount(balance: number, locked: number, minBalance: number): number {
    if (!(locked > 0)) return balance;
    return Math.max(0, Math.round((balance - locked - minBalance) * 100) / 100);
}

/**
 * Refuses a debit on RD/CD that would leave less than (active lien + minimum balance). `debits` = member -> total debited
 * on L1004 by the voucher. The balance is read from member_balances (the figure the withdrawal window uses).
 */
export async function assertRdDebitsKeepLien(runner: Runner, debits: Map<string, number>): Promise<void> {
    if (debits.size === 0) return;
    const liens = await activeLienByMember(runner, [...debits.keys()]);
    if (liens.size === 0) return;
    const minBalance = await readRdMinBalance(runner);
    for (const [mbno, locked] of liens) {
        const debit = debits.get(mbno) ?? 0;
        if (!(debit > 0)) continue;
        const rows = await runner.query(`SELECT COALESCE(compulsory_deposit, 0)::float AS bal FROM member_balances WHERE mbno::text = $1`, [mbno]);
        const have = Number(rows?.[0]?.bal ?? 0);
        const free = freeRdAmount(have, locked, minBalance);
        if (debit > free + 0.005) {
            throw new BadRequestException(
                `Member ${mbno}: ₹${locked.toLocaleString('en-IN')} of the RD/CD is locked as security for a Loan Against RD and ₹${minBalance.toLocaleString('en-IN')} must stay free, ` +
                `so at most ₹${free.toLocaleString('en-IN')} can be debited from RD/CD (₹${debit.toLocaleString('en-IN')} was asked).`);
        }
    }
}
