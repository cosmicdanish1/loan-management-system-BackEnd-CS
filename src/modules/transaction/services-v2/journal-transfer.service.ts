import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CreateJournalVoucherDto } from '../dto/journal-transfer.dto';
import { generateVoucherNo } from '../../shared/utils/voucher-utils';
import { lockNextId } from '../../shared/utils/ledger-lock';
import { assertPostingDateOpen, resolvePostingDate } from '../../shared/utils/posting-date';
import { memberBalanceColumn } from '../../shared/utils/member-balance-columns';
import { AuditLogService } from '../../../common/logging/audit.service';
import { assertRdDebitsKeepLien } from '../../shared/utils/rd-lien-guard';

/** Account type stamped on a journal line, by head code (same tags the legacy / migrated ledger uses). */
const JOURNAL_ACC_TYPE: Record<string, string> = {
    A1002: 'RLN', // regular loan
    A1047: 'ALN', // emergency loan
    L1004: 'CD',  // compulsory deposit
    L1001: 'SHR', // share capital
    L1002: 'MD',  // member deposit
    L1045: 'MD1', // member deposit 1
};

/** ES-868: cash in hand, bank heads (headtype BANK) and the "current account with bank" group (parent A1007) */
export function isCashOrBankHead(h: { code?: any; headtype?: any; parent_code?: any }): boolean {
    const type = String(h.headtype ?? '').trim().toUpperCase();
    const code = String(h.code ?? '').trim().toUpperCase();
    return type === 'CINH' || type === 'BANK' || code === 'A1001' || String(h.parent_code ?? '').trim().toUpperCase() === 'A1007';
}

/** ES-869: regular / emergency loan heads */
export function isLoanHead(h: { code?: any; headtype?: any }): boolean {
    const type = String(h.headtype ?? '').trim().toUpperCase();
    const code = String(h.code ?? '').trim().toUpperCase();
    return type === 'RLN' || type === 'ALN' || code === 'A1002' || code === 'A1047';
}

@Injectable()
export class JournalTransferService {
    private readonly logger = new Logger(JournalTransferService.name);

    constructor(private readonly dataSource: DataSource) { }

    /**
     * Create a balanced Journal voucher in PENDING status.
     *
     * Nothing is posted to the ledger or to member balances here: the voucher (and its staged
     * `transactions` rows, pass_flag 'N') must be approved in Pass Transactions, which does the
     * real posting (PassTransactionService.passTransaction) and can reverse it again.
     */
    async postJournalEntry(dto: CreateJournalVoucherDto, username: string = 'admin') {
        if (!dto.rows?.length) {
            throw new BadRequestException('Journal entry requires at least two rows');
        }

        // Money is whole paise. An amount with a third decimal (100.005) used to be stored as typed, and the old
        // 0.01 balance tolerance let a debit and credit that differ by up to 0.01 through, so a "balanced" entry
        // could post an unbalanced ledger. Every amount must be a whole number of paise and the totals must match exactly.
        const amountFields = dto.rows.flatMap(row => [Number(row.debit || 0), Number(row.credit || 0)]);
        if (amountFields.some(a => !Number.isFinite(a))) {
            throw new BadRequestException('Debit and credit must be valid numbers');
        }
        if (amountFields.some(a => Math.abs(a * 100 - Math.round(a * 100)) > 1e-6)) {
            throw new BadRequestException('Debit and credit amounts can have at most 2 decimal places');
        }
        const toPaise = (n: number) => Math.round(n * 100);
        const totalDebitPaise = dto.rows.reduce((sum, row) => sum + toPaise(Number(row.debit || 0)), 0);
        const totalCreditPaise = dto.rows.reduce((sum, row) => sum + toPaise(Number(row.credit || 0)), 0);
        const totalDebit = totalDebitPaise / 100;
        const totalCredit = totalCreditPaise / 100;

        if (totalDebitPaise !== totalCreditPaise) {
            throw new BadRequestException(`Unbalanced Journal Entry: Total Debit (₹${totalDebit}) must equal Total Credit (₹${totalCredit})`);
        }
        if (totalDebit <= 0) {
            throw new BadRequestException('Amount must be greater than zero');
        }
        if (dto.rows.some(row => Number(row.debit || 0) < 0 || Number(row.credit || 0) < 0)) {
            throw new BadRequestException('Debit and credit amounts cannot be negative');
        }

        const postingRows = dto.rows.filter(row => Number(row.debit || 0) > 0 || Number(row.credit || 0) > 0);
        if (postingRows.length < 2) {
            throw new BadRequestException('At least two rows with amounts required');
        }
        if (postingRows.some(row => Number(row.debit || 0) > 0 && Number(row.credit || 0) > 0)) {
            throw new BadRequestException('A row cannot have both a debit and a credit amount');
        }

        // Member-to-Member is a member-level adjustment, e.g. refunding 5,000 of excess principal: the loan-head row
        // names the member and the counter row (Cash in Hand) has no member. So at least one row must name a member;
        // rows without one are plain head rows. (A transfer with no member at all is a Head-to-Head entry.)
        if (dto.transferType === 'memberToMember' && !postingRows.some(row => row.mbno)) {
            throw new BadRequestException('A Member-to-Member transfer needs a member number on at least one row');
        }

        // The RD/SD reference is stored in a numeric account-number column; text used to be silently turned into 0.
        if (postingRows.some(row => String(row.rdSdSrNo ?? '').trim() !== '' && !/^\d{1,15}$/.test(String(row.rdSdSrNo).trim()))) {
            throw new BadRequestException('RD / SD Sr No must be a number (digits only)');
        }

        const normalizedCodes = postingRows.map(row => (row.code || '').toString().trim().toUpperCase());
        if (normalizedCodes.some(code => !code)) {
            throw new BadRequestException('Every posting row requires a head code');
        }

        // A journal whose rows all hit the same account (same head and same member) moves nothing: the debit
        // and credit cancel out and only add noise to the ledger and Day Book. (ES-324)
        const distinctAccounts = new Set(postingRows.map((row, i) => `${normalizedCodes[i]}|${row.mbno ?? ''}`));
        if (distinctAccounts.size < 2) {
            throw new BadRequestException('Debit and credit are on the same account; the entry would not move anything');
        }

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // Reject any head code that doesn't exist in headmaster — an unvalidated code
            // silently truncated to 5 chars and posted straight to the ledger, where it can
            // never join back to a real head in Trial Balance / General Ledger / Balance Sheet.
            const uniqueCodes = [...new Set(normalizedCodes)];
            const validHeads = await queryRunner.query(
                `SELECT code, headtype, parent_code FROM headmaster WHERE UPPER(TRIM(code)) = ANY($1)`, [uniqueCodes]
            );
            const validCodeSet = new Set(validHeads.map((h: any) => h.code.toString().trim().toUpperCase()));
            const invalidCodes = uniqueCodes.filter(code => !validCodeSet.has(code));
            if (invalidCodes.length > 0) {
                throw new BadRequestException(`Unknown head code(s): ${invalidCodes.join(', ')}`);
            }
            // ES-868: a journal moves no cash. A cash-in-hand or bank head here would change the ledger cash with no
            // Cash Book line, so ledger cash and the Cash Book would differ. Use a receipt / payment voucher for cash.
            const cashHeads = validHeads.filter((h: any) => isCashOrBankHead(h)).map((h: any) => h.code.toString().trim());
            if (cashHeads.length > 0) {
                throw new BadRequestException(`Cash / bank head(s) ${cashHeads.join(', ')} cannot be used in a Journal Transfer because no cash is moved. Use a Receipt or Payment voucher.`);
            }
            // ES-869: loan heads are maintained by the loan screens (loan_master and the loan sub-ledger); a journal on
            // them would change the ledger and the member balance but not the loan record.
            const loanHeads = validHeads.filter((h: any) => isLoanHead(h)).map((h: any) => h.code.toString().trim());
            if (loanHeads.length > 0) {
                throw new BadRequestException(`Loan head(s) ${loanHeads.join(', ')} cannot be used in a Journal Transfer because the loan record would not change. Use the loan screens (disbursement, repayment, re-agreement).`);
            }

            // Reject any member number that doesn't exist — an unvalidated mbno posts a
            // phantom member into the ledger with no way to ever look it up again.
            const uniqueMbnos = [...new Set(postingRows.filter(r => r.mbno).map(r => r.mbno))];
            if (uniqueMbnos.length > 0) {
                const validMembers = await queryRunner.query(
                    `SELECT mbno, isactive FROM member_master WHERE mbno = ANY($1)`, [uniqueMbnos]
                );
                const validMbnoSet = new Set(validMembers.map((m: any) => Number(m.mbno)));
                const invalidMbnos = uniqueMbnos.filter(mbno => !validMbnoSet.has(Number(mbno)));
                if (invalidMbnos.length > 0) {
                    throw new BadRequestException(`Unknown member number(s): ${invalidMbnos.join(', ')}`);
                }
                // ES-1004: a journal never posts to a member who has been marked inactive (same rule as demand generation)
                const inactiveMbnos = validMembers.filter((m: any) => String(m.isactive ?? '').trim().toUpperCase() === 'N').map((m: any) => Number(m.mbno));
                if (inactiveMbnos.length > 0) {
                    throw new BadRequestException(`Inactive member number(s): ${inactiveMbnos.join(', ')}. A journal cannot be posted to an inactive member.`);
                }
            }

            // ES-867: a debit that takes a member's CD / share / MD / MD1 below zero is refused when the voucher is raised
            // (the user sees it at once) and again at Pass. The rows of this journal are added up per member and head first.
            const net = new Map<string, { mbno: number; head: string; col: string; label: string; move: number }>();
            for (const r of postingRows) {
                if (!r.mbno) continue;
                const head = (r.code || '').toString().trim().toUpperCase();
                const column = memberBalanceColumn(head, JOURNAL_ACC_TYPE[head]);
                if (!column || column.type !== 'LIABILITY') continue;
                const key = `${r.mbno}|${column.col}`;
                const e = net.get(key) ?? { mbno: Number(r.mbno), head, col: column.col, label: head, move: 0 };
                e.move += Number(r.credit || 0) - Number(r.debit || 0);
                net.set(key, e);
            }
            for (const e of net.values()) {
                if (e.move >= 0) continue;
                const bal = await queryRunner.query(`SELECT ${e.col}::numeric AS bal FROM member_balances WHERE mbno = $1`, [e.mbno]);
                const have = Number(bal?.[0]?.bal ?? 0);
                if (have + e.move < -0.005) {
                    const what = ({ compulsory_deposit: 'CD / RD balance', shares: 'share capital', frsbalance: 'MD / MD1 balance' } as Record<string, string>)[e.col] || e.col;
                    throw new BadRequestException(
                        `Member ${e.mbno} holds only ₹${have.toFixed(2)} of ${what}, so ₹${Math.abs(e.move).toFixed(2)} cannot be debited in this journal.`);
                }
            }

            // ES-1105: RD/CD that secures a Loan Against RD (and the minimum balance) cannot be debited here
            const rdDebits = new Map<string, number>();
            for (const r of postingRows) {
                if (r.mbno && (r.code || '').toString().trim().toUpperCase() === 'L1004' && Number(r.debit || 0) > 0) {
                    rdDebits.set(String(r.mbno), (rdDebits.get(String(r.mbno)) || 0) + Number(r.debit));
                }
            }
            await assertRdDebitsKeepLien(queryRunner, rdDebits);

            // The journal is dated by the client's Date setting for this window (Day End > Date settings): the Day-End
            // WORKING date by default, or the real date of the day. Never the date a screen sends. A closed day or a
            // closed financial year is refused here too.
            const posting = await resolvePostingDate(queryRunner, 'JOURNAL_TRANSFER_ENTRY');
            const workingDay = posting.date;
            await assertPostingDateOpen(queryRunner, workingDay);

            const voucherNo = await generateVoucherNo(queryRunner, 'J');

            // 1. Create Voucher Header — PENDING (not POSTED)
            const nextVchrId = await this.getNextId(queryRunner, 'vouchers', 'id');

            // Build memberId from first row with a member number (for the voucher header)
            const firstMemberRow = postingRows.find(r => r.mbno);
            const memberId = firstMemberRow ? firstMemberRow.mbno : null;

            await queryRunner.query(`
                INSERT INTO vouchers (
                    id, "voucherNumber", "voucherDate", "voucherType", "totalAmount",
                    "description", "memberId", "status", "remarks", "createdAt"
                ) VALUES ($1, $2, COALESCE($7::timestamp, NOW()), 'JOURNAL', $3, $4, $5, 'PENDING', $6, NOW())
            `, [
                nextVchrId,
                voucherNo,
                totalDebit,
                dto.narration || 'Journal Transfer Entry',
                memberId,
                `JV_TYPE:${dto.transferType || 'headToHead'}|CHQ:${dto.chequeNo || ''}`,
                workingDay,
            ]);

            // 2. Insert transaction rows — pass_flag = 'N' (pending, NOT posted)
            let currentTransNo = await this.getNextId(queryRunner, 'transactions', 'trans_no');

            for (const row of postingRows) {
                const debit = Number(row.debit || 0);
                const credit = Number(row.credit || 0);
                const amount = debit > 0 ? debit : credit;
                const type = debit > 0 ? 'DR' : 'CR';
                const headCode = (row.code || '').toString().trim().toUpperCase();
                // Member heads carry their account type like every other posting (and like the migrated legacy
                // journals): loans RLN / ALN, compulsory deposit CD, share capital SHR, MD / MD1 deposits. Otherwise the
                // Member Ledger's CD / share / loan columns and the Loan Position panel would not see this journal.
                // Pass Transactions copies the staged acc_type onto the ledger row. Other heads keep 'JV'.
                const rowAccType = JOURNAL_ACC_TYPE[headCode] ?? 'JV';

                await queryRunner.query(`
                    INSERT INTO transactions (
                        trans_no, trans_type, trans_date, mbno, acc_no, acc_type, trans_amt,
                        receipt_vchr_no, vchr_type, modeofpay, pass_flag, cashier_flag,
                        code, narration, username, cheq_no, cheq_amt
                    ) VALUES ($1, $2, COALESCE($12::timestamp, NOW()), $3, $4, $5, $6, $7, 'JV', 'J', 'N', 'N', $8, $9, $10, $11, 0)
                `, [
                    currentTransNo++,
                    type,
                    row.mbno || null,
                    Number(row.rdSdSrNo || 0) || 0,
                    rowAccType,
                    amount,
                    voucherNo,
                    headCode || null,
                    row.narration || dto.narration,
                    username,
                    dto.chequeNo || null,
                    workingDay,
                ]);
            }

            await queryRunner.commitTransaction();
            AuditLogService.record('JOURNAL_TRANSFER', username, `Journal voucher ${voucherNo} created (pending), ${postingRows.length} entries`, { amount: Number(totalDebit) });
            this.logger.log(`Journal voucher ${voucherNo} created (PENDING) — ${postingRows.length} entries, Total: ${totalDebit}`);

            return {
                success: true,
                message: `Journal voucher ${voucherNo} created for ${posting.source === 'working-date' ? 'working date' : 'system date'} ${workingDay}. Go to Pass Transactions to post.`,
                voucherNo,
                voucherDate: workingDay,
            };

        } catch (error) {
            await queryRunner.rollbackTransaction();
            this.logger.error('Journal Entry Failed', error);
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    // No unique constraint exists on any of these id/trans_no columns (NOT NULL only), so a bare
    // MAX()+1 read lets two concurrent transactions silently compute and insert the same id. A
    // transaction-scoped advisory lock serializes callers without needing a new sequence object.
    private async getNextId(queryRunner: any, table: string, col: string): Promise<number> {
        await lockNextId(queryRunner, table, col); // ES-495: one shared key per table and column
        const res = await queryRunner.query(`SELECT COALESCE(MAX(${col}), 0) + 1 as next_id FROM ${table}`);
        return parseInt(res[0].next_id);
    }
}
