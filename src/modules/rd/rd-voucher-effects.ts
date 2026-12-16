import { BadRequestException } from '@nestjs/common';

/**
 * ES-844: what an RD/CD counter payment or withdrawal voucher changed in the RD instalment ledger / balance events, so that
 * reversing the voucher in Pass Transactions can put exactly that back. (The generic reversal only knew the ledger,
 * cash book and member balance, so the month stayed PAID and the withdrawn amount stayed after a reversal.)
 */
interface SqlRunner { query(sql: string, params?: any[]): Promise<any> }

export const RD_COUNTER_REMARKS = 'RD_CD_COUNTER';
export const RD_WITHDRAWAL_REMARKS = 'RD_CD_WITHDRAWAL';
export type RdEffectKind = 'PAID' | 'WITHDRAWN_INST' | 'WITHDRAWN_POT';

let ensured = false;
export async function ensureRdVoucherEffects(runner: SqlRunner): Promise<void> {
    if (ensured) return;
    await runner.query(`CREATE TABLE IF NOT EXISTS rd_voucher_effects (
        id serial PRIMARY KEY,
        voucher_no varchar(30) NOT NULL,
        kind varchar(20) NOT NULL,
        installment_id integer,
        event_id integer,
        amount numeric(14,2) NOT NULL,
        created_at timestamp NOT NULL DEFAULT now()
    )`);
    await runner.query(`CREATE INDEX IF NOT EXISTS idx_rd_voucher_effects_voucher ON rd_voucher_effects (voucher_no)`);
    ensured = true;
}
/** test hook */
export const resetRdVoucherEffectsCache = () => { ensured = false; };

export async function recordRdEffect(runner: SqlRunner, voucherNo: string | undefined, kind: RdEffectKind, amount: number, ref: { installmentId?: number | null; eventId?: number | null } = {}): Promise<void> {
    if (!voucherNo || !(amount > 0)) return;
    await ensureRdVoucherEffects(runner);
    await runner.query(
        `INSERT INTO rd_voucher_effects (voucher_no, kind, installment_id, event_id, amount) VALUES ($1, $2, $3, $4, $5)`,
        [voucherNo, kind, ref.installmentId ?? null, ref.eventId ?? null, Math.round(amount * 100) / 100],
    );
}

/** Undoes the RD instalment ledger / balance-event part of an RD/CD voucher (member balance, ledger and cash book are the generic reversal's job). */
export async function undoRdVoucherEffects(runner: SqlRunner, voucherNo: string, remarks: string, voucherAmount: number): Promise<{ restored: number }> {
    if (remarks !== RD_COUNTER_REMARKS && remarks !== RD_WITHDRAWAL_REMARKS) return { restored: 0 };
    await ensureRdVoucherEffects(runner);
    const effects: Array<{ kind: RdEffectKind; installment_id: number | null; event_id: number | null; amount: string }> =
        await runner.query(`SELECT kind, installment_id, event_id, amount FROM rd_voucher_effects WHERE voucher_no = $1 ORDER BY id`, [voucherNo]);
    let restored = 0;

    if (remarks === RD_COUNTER_REMARKS) {
        // vouchers passed before this tracking existed: the month row that still carries this receipt number
        let items = effects.filter((e) => e.kind === 'PAID').map((e) => ({ id: e.installment_id as number, amount: Number(e.amount) }));
        if (items.length === 0) {
            const rows = await runner.query(`SELECT id FROM rd_installment_ledger WHERE receipt_no = $1`, [voucherNo]);
            if (rows.length !== 1 || !(voucherAmount > 0)) {
                throw new BadRequestException(`Voucher ${voucherNo} is an RD/CD counter payment, but the instalment month it paid cannot be identified, so it cannot be reversed here. Please contact support.`);
            }
            items = [{ id: Number(rows[0].id), amount: voucherAmount }];
        }
        for (const it of items) {
            const row = (await runner.query(`SELECT paid_amount, withdrawn_amount FROM rd_installment_ledger WHERE id = $1 FOR UPDATE`, [it.id]))[0];
            if (!row) throw new BadRequestException(`The instalment month paid by voucher ${voucherNo} no longer exists, so it cannot be reversed here. Please contact support.`);
            const newPaid = Math.round((Number(row.paid_amount) - it.amount) * 100) / 100;
            if (newPaid < 0 || newPaid + 0.004 < Number(row.withdrawn_amount)) {
                throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: money from that instalment month has already been withdrawn. Reverse the withdrawal voucher first.`);
            }
            await runner.query(
                `UPDATE rd_installment_ledger SET paid_amount = $1, receipt_no = CASE WHEN receipt_no = $2 THEN NULL ELSE receipt_no END,
                        narration = LEFT(COALESCE(narration, '') || $3, 255) WHERE id = $4`,
                [newPaid, voucherNo, ` | Payment of ${it.amount} reversed (${voucherNo})`, it.id],
            );
            restored++;
        }
        return { restored };
    }

    // withdrawal
    if (effects.length === 0) {
        throw new BadRequestException(`Voucher ${voucherNo} is an RD/CD withdrawal passed before reversals were tracked, so what it took from the instalment months cannot be restored automatically. Please contact support.`);
    }
    for (const e of effects) {
        if (e.kind === 'WITHDRAWN_INST' && e.installment_id) {
            const row = (await runner.query(`SELECT withdrawn_amount FROM rd_installment_ledger WHERE id = $1 FOR UPDATE`, [e.installment_id]))[0];
            if (!row || Number(row.withdrawn_amount) + 0.004 < Number(e.amount)) {
                throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: the withdrawn amount recorded on the instalment month has changed since. Please contact support.`);
            }
            await runner.query(
                `UPDATE rd_installment_ledger SET withdrawn_amount = GREATEST(0, withdrawn_amount - $1),
                        narration = LEFT(COALESCE(narration, '') || $2, 255) WHERE id = $3`,
                [Number(e.amount), ` | Withdrawal of ${e.amount} reversed (${voucherNo})`, e.installment_id],
            );
            restored++;
        } else if (e.kind === 'WITHDRAWN_POT' && e.event_id) {
            const last = await runner.query(
                `SELECT id FROM rd_balance_events WHERE (mbno, yearcode) = (SELECT mbno, yearcode FROM rd_balance_events WHERE id = $1) ORDER BY event_date DESC, id DESC LIMIT 1`,
                [e.event_id]);
            if (last.length === 0) continue; // the event is already gone
            if (Number(last[0].id) !== Number(e.event_id)) {
                throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: a later RD balance event exists for this member, so the opening-balance withdrawal cannot be taken out of the middle of the history. Please contact support.`);
            }
            await runner.query(`DELETE FROM rd_balance_events WHERE id = $1`, [e.event_id]);
            restored++;
        }
    }
    return { restored };
}
