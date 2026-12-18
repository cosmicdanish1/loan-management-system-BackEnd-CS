import { BadRequestException } from '@nestjs/common';

/**
 * ES-835 / ES-836 / ES-837 / ES-838: one place that moves a member's stored balance (member_balances) for a posted
 * receipt / payment / journal line, so every voucher kind follows the same rules.
 *
 *  - the member's row is created when it does not exist (a member saved with no starting deposit has none), instead of
 *    the ledger being posted and the balance silently not stored (ES-836);
 *  - the row is read FOR UPDATE, so two vouchers on one member run one after the other (ES-454);
 *  - a deposit (CD / share / FRS) can not be paid out below zero (ES-837), a loan can not be repaid below zero (ES-825);
 *  - a share / CD payment can not leave less than the cover the member's open regular loan needs (ES-838): the same
 *    RULE_LOAN_R_SHARE_PCT / RULE_LOAN_R_RD_PCT % of the loan outstanding that eligibility asks for when the loan is taken.
 */
export interface BalanceColumn { col: string; type: 'LIABILITY' | 'ASSET' }

type Runner = { query: (sql: string, params?: any[]) => Promise<any> };

const COLUMN_LABEL: Record<string, string> = {
    compulsory_deposit: 'compulsory deposit (CD)',
    shares: 'share capital',
    frsbalance: 'FRS (MD / MD1)',
    regularloan: 'regular loan',
    emergency_loan_balance: 'emergency loan',
};

async function rule(runner: Runner, key: string, fallback: number): Promise<number> {
    try {
        const rows = await runner.query(`SELECT value FROM system_configs WHERE key = $1 AND "isActive" = true LIMIT 1`, [key]);
        const n = Number(rows?.[0]?.value);
        return rows?.[0]?.value !== undefined && rows?.[0]?.value !== null && rows?.[0]?.value !== '' && Number.isFinite(n) ? n : fallback;
    } catch {
        return fallback;
    }
}

/** The cover (share / CD) the member's open regular loan needs, 0 when there is no loan or the rule is switched off. */
export async function requiredCover(runner: Runner, mbno: string | number, col: string, regularLoan: number): Promise<number> {
    if (!(regularLoan > 0)) return 0;
    if (col !== 'shares' && col !== 'compulsory_deposit') return 0;
    try {
        const apply = await runner.query(`SELECT value FROM system_configs WHERE key = 'RULE_LOAN_ELIGIBILITY_APPLY_RLN' AND "isActive" = true LIMIT 1`);
        const raw = apply?.[0]?.value;
        if (raw !== undefined && raw !== null && raw !== '' && !(raw === 'true' || raw === '1' || raw === 'Y')) return 0;
        const mode = await runner.query(`SELECT value FROM system_configs WHERE key = 'RULE_LOAN_R_SHORTFALL_MODE' AND "isActive" = true LIMIT 1`);
        if (String(mode?.[0]?.value ?? '').toUpperCase() === 'IGNORE') return 0;
    } catch { /* default: the rule applies */ }
    const pct = col === 'shares' ? await rule(runner, 'RULE_LOAN_R_SHARE_PCT', 5) : await rule(runner, 'RULE_LOAN_R_RD_PCT', 5);
    return Math.round(regularLoan * (pct / 100) * 100) / 100;
}

export async function applyMemberBalanceLine(
    runner: Runner,
    p: {
        mbno: string | number; voucherNo: string; headCode: string; balCol: BalanceColumn;
        side: 'DR' | 'CR'; amount: number;
        /** receipt / payment vouchers also keep the cover a member's open loan needs (a journal settles loans from CD / share) */
        enforceCover: boolean;
    },
): Promise<{ before: number; after: number }> {
    const { mbno, voucherNo, headCode, balCol, side, amount } = p;
    let rows = await runner.query(
        // ES-454: FOR UPDATE, so two vouchers on the same member balance run one after the other
        `SELECT COALESCE(${balCol.col}, 0) AS bal, COALESCE(regularloan, 0) AS rln FROM member_balances WHERE mbno = $1 FOR UPDATE`, [mbno]);
    if (rows.length === 0) {
        // ES-836: the member has no balance row yet (saved with no starting deposit); the first posting creates it
        await runner.query(`INSERT INTO member_balances (mbno) VALUES ($1)`, [mbno]);
        rows = await runner.query(
            `SELECT COALESCE(${balCol.col}, 0) AS bal, COALESCE(regularloan, 0) AS rln FROM member_balances WHERE mbno = $1 FOR UPDATE`, [mbno]);
    }
    const before = parseFloat(rows[0].bal) || 0;
    const up = balCol.type === 'LIABILITY' ? side === 'CR' : side === 'DR';
    const after = Math.round((before + (up ? amount : -amount)) * 100) / 100;
    const label = COLUMN_LABEL[balCol.col] ?? balCol.col;

    if (balCol.type === 'ASSET' && after < -0.005) {
        // ES-825: a repayment larger than what the member owes is refused instead of driving the loan below zero
        throw new BadRequestException(
            `Voucher ${voucherNo}: member ${mbno} owes only ₹${before.toFixed(2)} on ${headCode}, so a repayment of ₹${amount.toFixed(2)} cannot be passed. Reject the voucher or correct the amount.`);
    }
    if (balCol.type === 'LIABILITY' && after < -0.005) {
        // ES-837: a deposit can not be paid out for more than the member holds
        throw new BadRequestException(
            `Voucher ${voucherNo}: member ${mbno} holds only ₹${before.toFixed(2)} of ${label}, so ₹${amount.toFixed(2)} cannot be paid out. Reject the voucher or correct the amount.`);
    }
    if (balCol.type === 'LIABILITY' && side === 'DR' && ['L1002', 'L1045'].includes(String(headCode).trim().toUpperCase())) {
        // ES-1106: MD (L1002) and MD1 (L1045) share one balance column, but they are two heads in the ledger. MD1 money must not
        // cover an MD payout (or the other way round), or the head goes to a debit balance. The head's own ledger net is checked.
        const head = String(headCode).trim().toUpperCase();
        const net = await runner.query(
            `SELECT COALESCE(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('CR','R') THEN trans_amt::numeric ELSE -trans_amt::numeric END), 0)::float AS net FROM ledger WHERE TRIM(code) = $1 AND mbno::numeric = $2::numeric`,
            [head, mbno]);
        // the voucher's own ledger row is already written when this runs, so the net is what the head holds AFTER the payout
        const headNetAfter = Number(net?.[0]?.net ?? 0);
        const headNet = headNetAfter + amount;
        if (headNetAfter < -0.005) {
            throw new BadRequestException(
                `Voucher ${voucherNo}: member ${mbno} holds only ₹${Math.max(0, headNet).toFixed(2)} on ${head === 'L1002' ? 'MD (L1002)' : 'MD1 (L1045)'}, so ₹${amount.toFixed(2)} cannot be paid out of it. The other MD head cannot cover it. Reject the voucher or correct the amount.`);
        }
    }
    if (p.enforceCover && balCol.type === 'LIABILITY' && side === 'DR') {
        // ES-838: while the member has an open regular loan, the share / CD that covers it stays
        const need = await requiredCover(runner, mbno, balCol.col, parseFloat(rows[0].rln) || 0);
        if (need > 0 && after < need - 0.005) {
            throw new BadRequestException(
                `Voucher ${voucherNo}: member ${mbno} has an open regular loan of ₹${(parseFloat(rows[0].rln) || 0).toFixed(2)} that needs ₹${need.toFixed(2)} of ${label} as cover, ` +
                `so ₹${amount.toFixed(2)} cannot be paid out of ₹${before.toFixed(2)} (at most ₹${Math.max(0, before - need).toFixed(2)}). Close the loan first or reduce the amount.`);
        }
    }
    await runner.query(`UPDATE member_balances SET ${balCol.col} = $1 WHERE mbno = $2`, [after, mbno]);
    return { before, after };
}
