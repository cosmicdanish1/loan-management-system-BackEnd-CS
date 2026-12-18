import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import { activeLienByMember, readRdMinBalance, freeRdAmount } from '../../shared/utils/rd-lien-guard';
import { assertPostingDateOpen, resolvePostingDate } from '../../shared/utils/posting-date';
import { lockLedgerIds, lockNextId } from '../../shared/utils/ledger-lock';
import { DataSource } from 'typeorm';
import { isDebitNormal } from '../../shared/utils/balance-direction';
import { AuditLogService } from '../../../common/logging/audit.service';
import { generateVoucherNo } from '../../shared/utils/voucher-utils';

export interface TransferEntry {
    srNo: number;
    mbno: string;
    name: string;
    dbHeadBal: number;
    crHeadBal: number;
    dbAmt: number;
    crAmt: number;
    exCrAmt: number;
}

export interface GenerateResult {
    entries: TransferEntry[];
    totalDebit: number;
    totalCredit: number;
    excCredit: number;
}

type Runner = { query: (sql: string, params?: any[]) => Promise<any> };

/** Source module written on the staged voucher. Pass Transactions uses it to also write the Cash Book transfer lines. */
export const MEMBER_BALANCE_TRANSFER_SOURCE_MODULE = 'MEMBER_BALANCE_TRANSFER';

/** The window sends this when the Credit Limit box is left empty (no limit). */
export const NO_LIMIT = 999999999;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * How much of a member's debit-head balance goes to the credit head and how much to the excess head.
 * The legacy rule (Pr_MemberBalanceTransfer): the whole balance when the credit head stays within the limit after it
 * (limit >= credit-head balance + debit-head balance); otherwise only what is left under the limit
 * (limit - credit-head balance, never below 0); the rest goes to the excess head. (The legacy then zeroed this amount
 * by two later UPDATE statements, which is why its window never produced a transfer; that is not copied.)
 */
export function splitTransfer(dbHeadBal: number, crHeadBal: number, creditLimit: number): { crAmt: number; exCrAmt: number } {
    const db = round2(dbHeadBal);
    const crAmt = creditLimit >= crHeadBal + db ? db : Math.max(round2(creditLimit - crHeadBal), 0);
    return { crAmt: round2(crAmt), exCrAmt: round2(db - crAmt) };
}

@Injectable()
export class MemberBalanceTransferService {
    private readonly logger = new Logger(MemberBalanceTransferService.name);

    constructor(private readonly dataSource: DataSource) {}

    /** The heads must exist and be three different heads (the excess head is optional). Returns each head's type and side. */
    private async loadHeads(runner: Runner, debitHead: string, creditHead: string, excessHead: string) {
        const codes = [debitHead, creditHead, excessHead].map(c => String(c ?? '').trim()).filter(Boolean);
        if (!debitHead || !creditHead) throw new BadRequestException('Choose both the Debit Head and the Credit Head.');
        if (new Set(codes).size !== codes.length) {
            throw new BadRequestException('The Debit Head, the Credit Head and the Excess Head must be three different heads.');
        }
        const rows = await runner.query(`SELECT code, pflag, headtype FROM headmaster WHERE code = ANY($1)`, [codes]);
        const by = new Map<string, any>(rows.map((r: any) => [String(r.code).trim(), r]));
        for (const c of codes) {
            if (!by.has(c)) throw new BadRequestException(`Head ${c} does not exist.`);
        }
        // ES-871: the transfer takes a balance OFF the debit head and puts it on the credit head, which only works for heads
        // that hold a credit balance (deposits, shares, MD / FRS). A debit-normal head (a loan, Cash in Hand, a bank) was
        // debited again, doubling the loan instead of moving it, so these heads are refused.
        for (const c of codes) {
            if (isDebitNormal(by.get(c)?.pflag)) {
                throw new BadRequestException(`Head ${c} cannot be used in a Member Balance Transfer: only deposit, share and similar heads that hold a credit balance can be moved (not loans, cash or bank heads).`);
            }
        }
        const type = (c: string) => String(by.get(c)?.headtype ?? '').trim() || 'OTH';
        return {
            debitNormal: { db: isDebitNormal(by.get(debitHead)?.pflag), cr: isDebitNormal(by.get(creditHead)?.pflag) },
            accType: { db: type(debitHead), cr: type(creditHead), ex: excessHead ? type(excessHead) : 'OTH' },
        };
    }

    /** Balance of one head per member as on a date, in ONE grouped query (the legacy used one grouped report per head). */
    private async headBalances(runner: Runner, head: string, debitNormal: boolean, asOn: string, mbnos?: string[]): Promise<Map<string, number>> {
        const rows = await runner.query(
            `SELECT mbno::text AS mbno,
                    COALESCE(SUM(CASE WHEN trans_type = 'DR' THEN trans_amt::numeric ELSE 0 END), 0) AS dr,
                    COALESCE(SUM(CASE WHEN trans_type = 'CR' THEN trans_amt::numeric ELSE 0 END), 0) AS cr
               FROM ledger
              WHERE code = $1 AND mbno > 0 AND trans_date::date <= $2::date ${mbnos ? 'AND mbno::text = ANY($3)' : ''}
              GROUP BY mbno`,
            mbnos ? [head, asOn, mbnos] : [head, asOn],
        );
        const out = new Map<string, number>();
        for (const r of rows) {
            const dr = parseFloat(r.dr) || 0;
            const cr = parseFloat(r.cr) || 0;
            out.set(String(r.mbno), round2(debitNormal ? dr - cr : cr - dr));
        }
        return out;
    }

    private async computeEntries(
        runner: Runner,
        debitHead: string,
        creditHead: string,
        excessHead: string,
        creditLimit: number,
        balanceAsOn: string,
        onlyMbnos?: string[],
    ): Promise<TransferEntry[]> {
        const heads = await this.loadHeads(runner, debitHead, creditHead, excessHead);
        const only = onlyMbnos && onlyMbnos.length > 0 ? Array.from(new Set(onlyMbnos.map(String))) : undefined;

        const dbBal = await this.headBalances(runner, debitHead, heads.debitNormal.db, balanceAsOn, only);
        // ES-1105: RD/CD that secures a Loan Against RD (and the minimum balance) is not moved: only the free part is transferred
        if (debitHead.trim().toUpperCase() === 'L1004') {
            const liens = await activeLienByMember(runner, [...dbBal.keys()]);
            if (liens.size > 0) {
                const minBalance = await readRdMinBalance(runner);
                for (const [m, locked] of liens) dbBal.set(m, Math.min(dbBal.get(m) ?? 0, freeRdAmount(dbBal.get(m) ?? 0, locked, minBalance)));
            }
        }
        // Only a member with something to move: a balance that is zero or on the wrong side is left alone (ES-693)
        const candidates = [...dbBal.entries()].filter(([, b]) => b > 0.004).map(([m]) => m);
        if (candidates.length === 0) return [];

        // Active members that have a funds row, with their names (one query for all)
        const people = await runner.query(
            `SELECT m.mbno::text AS mbno,
                    REGEXP_REPLACE(TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.m_name,'') || ' ' || COALESCE(m.l_name,'')), '\\s+', ' ', 'g') AS name
               FROM member_master m
              WHERE m.mbno::text = ANY($1)
                AND (m.isactive = 'Y' OR m.isactive IS NULL)
                AND EXISTS (SELECT 1 FROM fundsmaster f WHERE f.mbno = m.mbno)
              ORDER BY m.mbno`,
            [candidates],
        );
        const crBal = await this.headBalances(runner, creditHead, heads.debitNormal.cr, balanceAsOn, people.map((p: any) => p.mbno));

        const entries: TransferEntry[] = [];
        for (const p of people) {
            const db = dbBal.get(p.mbno) ?? 0;
            const cr = crBal.get(p.mbno) ?? 0;
            const split = splitTransfer(db, cr, creditLimit);
            entries.push({
                srNo: entries.length + 1,
                mbno: p.mbno,
                name: String(p.name ?? '').trim(),
                dbHeadBal: db,
                crHeadBal: cr,
                dbAmt: round2(db),
                crAmt: split.crAmt,
                exCrAmt: split.exCrAmt,
            });
        }
        return entries;
    }

    async generate(
        debitHead: string,
        creditHead: string,
        creditLimit: number,
        excessHead: string,
        balanceAsOn: string,
    ): Promise<GenerateResult> {
        this.logger.log(`Generating member balance transfer: DR=${debitHead} CR=${creditHead} limit=${creditLimit}`);
        const entries = await this.computeEntries(this.dataSource, debitHead, creditHead, String(excessHead ?? '').trim(), creditLimit, balanceAsOn);

        const totalDebit = entries.reduce((s, e) => s + e.dbAmt, 0);
        const totalCredit = entries.reduce((s, e) => s + e.crAmt, 0);
        const excCredit = entries.reduce((s, e) => s + e.exCrAmt, 0);
        this.logger.log(`Generated ${entries.length} transfer entries. Total DR=${totalDebit} CR=${totalCredit} Exc=${excCredit}`);

        return { entries, totalDebit: round2(totalDebit), totalCredit: round2(totalCredit), excCredit: round2(excCredit) };
    }

    /**
     * ES-695: the transfer is no longer posted straight to the ledger. It is STAGED as a pending JOURNAL voucher (header in
     * `vouchers`, lines in `transactions` with pass_flag N), exactly like Journal Transfer Entry, and is posted by Pass
     * Transactions (ledger rows, member balances and Cash Book transfer lines). Until then nothing has moved, and a posted
     * transfer can be reversed or rejected like any other journal.
     * Only the member numbers sent by the window are trusted; the amounts are recomputed here from the ledger.
     */
    async post(
        entries: TransferEntry[],
        debitHead: string,
        creditHead: string,
        excessHead: string,
        postedBy: string = 'admin',
        creditLimit: number = NO_LIMIT,
        balanceAsOn?: string,
    ): Promise<{ success: boolean; message: string; voucherNo: string; voucherDate: string; members: number; totalDebit: number }> {
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            excessHead = String(excessHead ?? '').trim();
            debitHead = String(debitHead ?? '').trim();
            creditHead = String(creditHead ?? '').trim();

            // ES-691: the voucher is dated with the Day-End working date (or today's date when Day End > Date settings
            // says so for this window); a closed day or financial year refuses it. Pass checks the date again.
            const posting = await resolvePostingDate(queryRunner, 'MEMBER_BALANCE_TRANSFER');
            await assertPostingDateOpen(queryRunner, posting.date); // ES-458
            const asOn = balanceAsOn || posting.date;
            if (asOn > posting.date) {
                throw new BadRequestException(`Balance As On (${asOn}) cannot be after the posting date (${posting.date}).`);
            }

            // One staging at a time: the balances below are read AFTER the lock.
            await lockLedgerIds(queryRunner); // ES-445

            const mbnos = Array.from(new Set(entries.map(e => String(e.mbno))));
            if (mbnos.length === 0) throw new BadRequestException('There are no members to transfer.');
            const heads = await this.loadHeads(queryRunner, debitHead, creditHead, excessHead);
            const freshEntries = (await this.computeEntries(queryRunner, debitHead, creditHead, excessHead, creditLimit, asOn, mbnos))
                .filter(e => e.dbAmt > 0);
            if (freshEntries.length === 0) {
                throw new BadRequestException('None of these members has a balance to transfer any more. Generate the list again.');
            }

            // ES-421: the part above the credit limit must go to the excess head.
            const withExcess = freshEntries.filter(e => e.exCrAmt > 0);
            if (withExcess.length > 0 && !excessHead) {
                throw new BadRequestException(
                    `${withExcess.length} member(s) have more than the credit limit to transfer (e.g. member ${withExcess[0].mbno}: ${withExcess[0].exCrAmt}). Choose an excess head.`,
                );
            }

            // Two waiting vouchers for the same Debit Head would each move the whole balance and double the transfer when
            // both are passed. The first one has to be passed or rejected before another is made.
            const waiting = await queryRunner.query(
                `SELECT "voucherNumber" FROM vouchers
                  WHERE "sourceModule" = $1 AND status = 'PENDING' AND "deletedAt" IS NULL AND remarks LIKE $2 LIMIT 1`,
                [MEMBER_BALANCE_TRANSFER_SOURCE_MODULE, `%|MBT_DEBIT:${debitHead}|%`],
            );
            if (waiting.length > 0) {
                throw new BadRequestException(
                    `Voucher ${waiting[0].voucherNumber} for the Debit Head ${debitHead} is still waiting in Pass Transactions. Pass it or reject it before making another transfer for the same head.`,
                );
            }

            const voucherNo = await generateVoucherNo(queryRunner, 'J');
            const totalDebit = round2(freshEntries.reduce((s, e) => s + e.dbAmt, 0));
            const description = `Member Balance Transfer: ${debitHead} → ${creditHead}${excessHead ? ` (excess to ${excessHead})` : ''}`;

            // 1. Voucher header: PENDING, a journal, marked with the source module so Pass adds the Cash Book lines.
            await lockNextId(queryRunner, 'vouchers', 'id');
            const idRow = await queryRunner.query(`SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM vouchers`);
            await queryRunner.query(`
                INSERT INTO vouchers (
                    id, "voucherNumber", "voucherDate", "voucherType", "totalAmount", "description", "memberId",
                    "status", "remarks", "sourceModule", "createdAt"
                ) VALUES ($1, $2, $3::date, 'JOURNAL', $4, $5, NULL, 'PENDING', $6, $7, NOW())
            `, [
                parseInt(idRow[0].next_id), voucherNo, posting.date, totalDebit, description,
                `JV_TYPE:memberBalanceTransfer|MBT_DEBIT:${debitHead}|MBT_CREDIT:${creditHead}|MBT_EXCESS:${excessHead}|MBT_LIMIT:${creditLimit}|MBT_ASON:${asOn}|`,
                MEMBER_BALANCE_TRANSFER_SOURCE_MODULE,
            ]);

            // 2. Staged lines: pass_flag N. One DR on the debit head and one or two CR lines per member.
            await lockNextId(queryRunner, 'transactions', 'trans_no');
            const noRow = await queryRunner.query(`SELECT COALESCE(MAX(trans_no), 0) + 1 AS next_no FROM transactions`);
            let nextTransNo = parseInt(noRow[0].next_no);
            const stage = async (side: 'DR' | 'CR', code: string, accType: string, mbno: string, amount: number, narration: string) => {
                await queryRunner.query(`
                    INSERT INTO transactions (
                        trans_no, trans_type, trans_date, mbno, acc_no, acc_type, trans_amt,
                        receipt_vchr_no, vchr_type, modeofpay, pass_flag, cashier_flag,
                        code, narration, username, cheq_no, cheq_amt
                    ) VALUES ($1, $2, $3::date, $4, 0, $5, $6, $7, 'JV', 'J', 'N', 'N', $8, $9, $10, NULL, 0)
                `, [nextTransNo++, side, posting.date, mbno, accType, amount, voucherNo, code, narration, postedBy]);
            };

            for (const entry of freshEntries) {
                const toCredit = `Balance Transfer: ${debitHead} → ${creditHead}`;
                await stage('DR', debitHead, heads.accType.db, entry.mbno, entry.dbAmt, toCredit);
                if (entry.crAmt > 0) await stage('CR', creditHead, heads.accType.cr, entry.mbno, entry.crAmt, toCredit);
                if (entry.exCrAmt > 0) {
                    await stage('CR', excessHead, heads.accType.ex, entry.mbno, entry.exCrAmt, `Balance Transfer Excess: ${debitHead} → ${excessHead}`);
                }
            }

            await queryRunner.commitTransaction();
            AuditLogService.record('BALANCE_TRANSFER', postedBy, `Member balance transfer ${debitHead} to ${creditHead} staged as voucher ${voucherNo} for ${freshEntries.length} members`);
            this.logger.log(`Member balance transfer staged: ${freshEntries.length} members, voucher ${voucherNo} (PENDING)`);

            return {
                success: true,
                message: `${freshEntries.length} member transfers saved as pending journal voucher ${voucherNo} dated ${posting.date}. Nothing has moved yet: open Pass Transactions to pass it (it can be reversed or rejected there).`,
                voucherNo,
                voucherDate: posting.date,
                members: freshEntries.length,
                totalDebit,
            };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            this.logger.error('Member balance transfer staging failed:', error);
            if (error instanceof HttpException) throw error;
            throw new Error('Failed to save member balance transfer: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }
}
