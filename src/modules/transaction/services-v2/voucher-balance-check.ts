import { Logger } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';

type Runner = { query: (sql: string, params?: any[]) => Promise<any> };

const balanceCheckLogger = new Logger('PassTransactionService');

/** Debit and credit may differ by at most this much (rounding of paise). */
export const BALANCE_TOLERANCE = 0.01;

/**
 * ES-850 (systemic): every voucher that is passed must leave the ledger balanced (total DR = total CR).
 * Called inside the Pass transaction just before the commit, so a window that forgets a leg (like the
 * re-agreement cash leg) is refused and rolled back instead of silently posting one-sided money.
 *
 * LEDGER_BALANCE_CHECK: ENFORCE (default) refuses, WARN only logs, OFF skips.
 * A voucher with no ledger rows is left alone (nothing was posted for it).
 */
export async function assertVoucherBalanced(runner: Runner, voucherNo: string): Promise<void> {
    const mode = String(process.env.LEDGER_BALANCE_CHECK || 'ENFORCE').toUpperCase();
    if (mode === 'OFF') return;

    const rows = await runner.query(
        `SELECT
            COALESCE(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('DR','D','P') THEN trans_amt ELSE 0 END), 0) AS dr,
            COALESCE(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('CR','C','R') THEN trans_amt ELSE 0 END), 0) AS cr,
            COUNT(*) AS n
           FROM ledger WHERE receipt_vchr_no = $1`,
        [voucherNo],
    );
    const n = Number(rows?.[0]?.n) || 0;
    if (n === 0) return;
    const dr = Number(rows[0].dr) || 0;
    const cr = Number(rows[0].cr) || 0;
    const diff = Math.round((dr - cr) * 100) / 100;
    if (Math.abs(diff) <= BALANCE_TOLERANCE) return;

    const message =
        `Voucher ${voucherNo} cannot be passed: the ledger would be out of balance ` +
        `(debit ₹${dr.toFixed(2)}, credit ₹${cr.toFixed(2)}, difference ₹${Math.abs(diff).toFixed(2)} on the ${diff > 0 ? 'debit' : 'credit'} side). ` +
        `Nothing was posted. Please report this voucher to support.`;
    if (mode === 'WARN') {
        balanceCheckLogger.warn(`${message}`);
        return;
    }
    throw new BadRequestException({ message, code: 'LEDGER_UNBALANCED' });
}
