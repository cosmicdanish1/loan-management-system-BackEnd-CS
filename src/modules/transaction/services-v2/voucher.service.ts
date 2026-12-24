import { lockNextId } from '../../shared/utils/ledger-lock';
import { BadRequestException, HttpException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { ensureVoucherAuditTable } from '../../shared/utils/voucher-audit';
import { DataSource } from 'typeorm';
import { SequenceGeneratorService } from '../../shared/services';
import { NotificationService } from '../../notification/services/notification.service';
import { NotificationChannel } from '../../notification/entities/notification-log.entity';
import { parseBusinessDate } from '../../shared/utils/date-utils';
import { assertPostingDateOpen, assertNotAfterWorkingDate, resolvePostingDate, postingDateAsDate } from '../../shared/utils/posting-date';
import { assertBankHead } from '../../loan/services-v2/loan-pending-voucher.util';
import { LoanReagreementService } from '../../loan/services-v2/reagreement/loan-reagreement.service';
import { AuditLogService } from '../../../common/logging/audit.service';
import { logCaught } from '../../../common/logging/log-caught';
import { principalHeadForLoanType, wrongLoanLineHead, REGULAR_LOAN_HEAD, EMERGENCY_LOAN_HEAD } from '../../loan/loan-interest-heads';

/** Voucher types this service stages; anything else is refused (ES-313) */
const VOUCHER_TYPES = ['RECEIPT', 'PAYMENT'];
/** One voucher line can not reach 100 crore (a typo guard, ES-313) */
const MAX_VOUCHER_AMOUNT = 999_999_999.99;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Voucher Service - Handles voucher generation and staging.
 * 
 * @version 2.2 - Refactored to use standard legacy tables (vouchers, transactions)
 * to comply with "no new table" constraint.
 */
/** ES-839: account type of a member head, the same tags the Receipt / Payment windows use */
const ACC_TYPE_BY_HEAD: Record<string, string> = { A1002: 'RLN', A1047: 'ALN', L1004: 'CD', L1001: 'SHR', L1002: 'MD', L1045: 'MD1' };

@Injectable()
export class VoucherService {
    private readonly logger = new Logger('VoucherService');

    constructor(
        private readonly dataSource: DataSource,
        private readonly sequenceGenerator: SequenceGeneratorService,
        private readonly notificationService: NotificationService,
        private readonly reagreementService: LoanReagreementService,
    ) { }

    /**
     * Create a generic voucher (Payment, Receipt, etc.)
     * Uses 'vouchers' and 'transactions' tables
     */
    async createVoucher(dto: any) {
        const queryRunner = this.dataSource.createQueryRunner();

        try {
            await queryRunner.connect();
            await queryRunner.startTransaction();

            // Identifiers only: the DTO also carries member names, narration and bank details.
            this.logger.log(`Creating generic ${dto.voucherType} voucher (${Array.isArray((dto as any).transactions) ? (dto as any).transactions.length : Array.isArray((dto as any).breakdown) ? (dto as any).breakdown.length : 0} lines) by ${dto.createdBy || 'SYSTEM'}`);

            // Normalize: accept 'transactions' or 'breakdown' from frontend callers
            const transactions: any[] = Array.isArray(dto.transactions)
                ? dto.transactions
                : Array.isArray(dto.breakdown)
                    ? dto.breakdown
                    : [];

            if (transactions.length === 0) {
                throw new BadRequestException('No transaction entries provided. At least one entry is required.');
            }

            const voucherType = String(dto.voucherType ?? '').trim().toUpperCase();
            if (!VOUCHER_TYPES.includes(voucherType)) {
                throw new BadRequestException(`voucherType must be one of ${VOUCHER_TYPES.join(', ')}.`);
            }
            dto.voucherType = voucherType;
            // the user who stages the voucher (the controller sets it from the signed-in user)
            const createdBy = String(dto.createdBy || 'SYSTEM').trim() || 'SYSTEM';

            // Entry validation: bad input is a 400, never a 500 from a failed INSERT. (ES-314)
            for (const [i, t] of transactions.entries()) {
                if (typeof t.amount === 'string' ? t.amount.trim() === '' || !Number.isFinite(Number(t.amount)) : typeof t.amount !== 'number' || !Number.isFinite(t.amount)) {
                    throw new BadRequestException(`Entry ${i + 1}: amount must be a number.`);
                }
                t.amount = Number(t.amount);
                if (t.amount <= 0 || t.amount > MAX_VOUCHER_AMOUNT) {
                    throw new BadRequestException(`Entry ${i + 1}: amount must be greater than 0 and not more than ${MAX_VOUCHER_AMOUNT}.`);
                }
            }
            // amounts are rupees and paise: at most 2 decimals (ES-313)
            for (const [i, t] of transactions.entries()) {
                if (Math.abs(Math.round(t.amount * 100) - t.amount * 100) > 1e-6) {
                    throw new BadRequestException(`Entry ${i + 1}: amount can have at most 2 decimal places.`);
                }
            }
            // ES-904: the remarks are free text; the posting path is chosen from tags the SERVER writes into them
            // (LOAN_CASE:, SIGN:, PAY_MODE:, BANK:, REAGREEMENT: ...), so a typed tag must never be accepted.
            const userRemarks = String(dto.remarks ?? '').trim();
            if (userRemarks.includes('|') || /\b(LOAN_CASE|SIGN|PAY_MODE|BANK|REAGREEMENT|OLD_CASE|NEW_CASE|ECASE|RCASE|RECEIPT_TYPE|PAYROLL_POSTING|MBT_DEBIT|MBT_CREDIT|NEW_MEMBER_CD|SOURCE)\s*:/i.test(userRemarks)) {
                throw new BadRequestException("Remarks cannot contain '|' or system tags such as LOAN_CASE:, SIGN: or PAY_MODE:. Write plain text.");
            }
            dto.remarks = userRemarks;
            dto.voucherDate = parseBusinessDate(dto.voucherDate, 'Voucher date');
            // ES-1135: a voucher dated on a closed day (or in a closed financial year) is refused now, so the maker hears it at once
            // and not only when somebody tries to pass it. Pass still checks again, because Day-End can close the day in between.
            await assertPostingDateOpen(queryRunner, dto.voucherDate);
            await assertNotAfterWorkingDate(queryRunner, dto.voucherDate, 'Voucher date'); // ES-1167: not ahead of the working date
            if (dto.chequeDate) dto.chequeDate = parseBusinessDate(dto.chequeDate, 'Cheque date', 365);
            if (dto.memberId !== undefined && dto.memberId !== null && dto.memberId !== '') {
                const member = await queryRunner.query(`SELECT mbno, isactive FROM member_master WHERE mbno::text = $1 LIMIT 1`, [String(dto.memberId).trim()]);
                if (member.length === 0) throw new BadRequestException(`Member ${dto.memberId} not found.`);
                // ES-841: no voucher for a member who has been made inactive
                if (String(member[0].isactive ?? 'Y').trim().toUpperCase() === 'N') throw new BadRequestException(`Member ${dto.memberId} is inactive; activate the member before posting a voucher.`);
            }
            const entryCodes = [...new Set(transactions.map((t: any) => (t.debitAccount || t.code || '').toString().trim()).filter(Boolean))];
            // ES-840: Cash in Hand is the counter leg, never a row; a member head (CD, share, MD, MD1, loan principal) needs a member
            if (entryCodes.includes('A1001')) throw new BadRequestException('Cash in Hand (A1001) is the counter account; do not use it as a row.');
            const noMember = dto.memberId === undefined || dto.memberId === null || dto.memberId === '' || Number(dto.memberId) === 0;
            const memberHead = entryCodes.find((c) => ACC_TYPE_BY_HEAD[c]);
            if (noMember && memberHead) throw new BadRequestException(`${memberHead} is a member account; choose the member for this voucher.`);
            if (entryCodes.length > 0) {
                const known = await queryRunner.query(`SELECT TRIM(code) AS code FROM headmaster WHERE TRIM(code) = ANY($1)`, [entryCodes]);
                const knownSet = new Set(known.map((h: any) => h.code.toString().trim()));
                const unknown = entryCodes.filter(c => !knownSet.has(c));
                if (unknown.length > 0) throw new BadRequestException(`Unknown head code(s): ${unknown.join(', ')}`);
            }

            // ES-859: the payment method decides cash or bank; the bank head is checked before anything is written.
            const payMethod = String(dto.paymentMethod ?? '').trim().toUpperCase();
            if (payMethod !== 'CASH' && payMethod !== 'BANK') throw new BadRequestException('paymentMethod must be CASH or BANK.');
            dto.paymentMethod = payMethod;
            if (payMethod === 'BANK') {
                const bankHead = String(dto.bankCode || dto.receiveIntoCode || '').trim();
                if (!bankHead) throw new BadRequestException('Bank mode requires bankCode (the bank head to debit/credit).');
                await assertBankHead(queryRunner, bankHead);
                dto.bankCode = bankHead;
                // Pass reads this tag (not the typed remarks) to post the voucher as a bank transfer, not cash
                dto.remarks = (dto.remarks ? dto.remarks : '') + `|PAY_MODE:BANK|BANK:${bankHead}`;
                dto.bankName = dto.bankName || bankHead;
            }

            // 1. Get sequential voucher number
            const voucherNumber = await this.sequenceGenerator.getNextVoucherNumber();

            // 2. Insert into 'vouchers' table
            const voucherHeaderQuery = `
                INSERT INTO vouchers (
                    "id", "voucherNumber", "voucherDate", "voucherType", "totalAmount", 
                    "description", "memberId", "payeeName", "status", "remarks", 
                    "chequeNumber", "chequeDate", "bankName", "createdAt"
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            `;

            const nextVoucherId = await this.getNextId(queryRunner, 'vouchers');
            const totalAmount = round2(transactions.reduce((sum: number, t: any) => sum + (t.amount || 0), 0));

            await queryRunner.query(voucherHeaderQuery, [
                nextVoucherId,
                voucherNumber,
                dto.voucherDate || new Date(),
                dto.voucherType,
                totalAmount,
                dto.description,
                dto.memberId || null,
                dto.payeeName || '',
                'PENDING',
                dto.remarks || '',
                dto.chequeNumber || null,
                dto.chequeDate || null,
                dto.bankName || null,
                new Date()
            ]);

            // 3. Insert breakdown into 'transactions' table
            for (const entry of transactions) {
                const transNo = await this.getNextId(queryRunner, 'transactions');
                const transQuery = `
                    INSERT INTO transactions (
                        trans_no, trans_type, trans_date, mbno, trans_amt, 
                        receipt_vchr_no, vchr_type, modeofpay, pass_flag, cashier_flag,
                        narration, code, username, acc_no, cheq_amt, acc_type
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
                `;

                await queryRunner.query(transQuery, [
                    transNo,
                    dto.voucherType === 'PAYMENT' ? 'P' : 'R', // P for Payment, R for Receipt
                    dto.voucherDate || new Date(),
                    dto.memberId || null,
                    entry.amount,
                    voucherNumber,
                    dto.voucherType === 'PAYMENT' ? 'PV' : 'RV', // PV: Payment Voucher, RV: Receipt Voucher
                    dto.paymentMethod === 'CASH' ? 'C' : 'B',
                    'N', // pass_flag (pending approval)
                    'N', // cashier_flag
                    entry.description || dto.description,
                    entry.debitAccount || entry.code || null,
                    createdBy,
                    entry.rdSrNo ? parseInt(entry.rdSrNo.replace(/[^0-9]/g, '')) || null : null,
                    0, // cheq_amt default
                    // ES-839: the account type follows the head (L1004 = CD ...), so Pass moves the member balance of that head
                    ACC_TYPE_BY_HEAD[(entry.debitAccount || entry.code || '').toString().trim()] ?? null,
                ]);
            }

            // ES-50: add the balancing cash/bank leg. Only the operator's lines were staged before, so
            // Cash in Hand / the bank head never moved. Receipt: DR cash/bank. Payment: CR cash/bank.
            const isCashMode = dto.paymentMethod === 'CASH';
            const counterCode = isCashMode ? 'A1001' : (dto.bankCode || dto.receiveIntoCode);
            if (!counterCode) {
                throw new BadRequestException('Bank mode requires bankCode (the bank head to debit/credit).');
            }
            if (!isCashMode) await assertBankHead(queryRunner, counterCode); // ES-814: the cash / bank counter leg must be a real bank head
            const isReceipt = dto.voucherType !== 'PAYMENT';
            const counterTransNo = await this.getNextId(queryRunner, 'transactions');
            await queryRunner.query(`
                INSERT INTO transactions (
                    trans_no, trans_type, trans_date, mbno, trans_amt,
                    receipt_vchr_no, vchr_type, modeofpay, pass_flag, cashier_flag,
                    narration, code, username, cheq_amt, acc_type
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'N', 'N', $9, $10, $12, 0, $11)
            `, [
                counterTransNo,
                isReceipt ? 'DR' : 'CR',
                dto.voucherDate || new Date(),
                dto.memberId || null,
                totalAmount,
                voucherNumber,
                isReceipt ? 'RV' : 'PV',
                isCashMode ? 'C' : 'B',
                dto.description,
                counterCode,
                counterCode === 'A1001' ? 'CINH' : 'BANK',
                createdBy,
            ]);

            await queryRunner.commitTransaction();
            this.logger.log(`Generic voucher ${voucherNumber} created successfully`);
            AuditLogService.record('VOUCHER_CREATED', String(createdBy), `${dto.voucherType} voucher ${voucherNumber} created`);

            // No member notification here: the voucher is only staged (PENDING) and may still be rejected, so telling
            // the member "processed" now would be wrong (ES-413). The member is to be told when the voucher is passed.

            return {
                success: true,
                message: 'Voucher created successfully',
                voucherNo: voucherNumber
            };

        } catch (error: any) {
            if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
            logCaught(this.logger, `Error creating generic voucher`, error);
            throw error instanceof HttpException ? error : new Error('Failed to create voucher: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Generate voucher for loan disbursement
     * Uses 'vouchers' table and 'transactions' table (pending)
     */
    async generateLoanVoucher(voucherData: any) {
        // A re-agreement is not a disbursement: it collects NR interest + penalty and moves no principal.
        if (await this.reagreementService.isReagreementCase(this.dataSource, voucherData.loanCaseNo)) {
            return this.reagreementService.createVoucher(String(voucherData.loanCaseNo), {
                paymentMode: voucherData.paymentMode, bankName: voucherData.bankName,
                chequeNo: voucherData.chequeNo, chequeDate: voucherData.chequeDate, narration: voucherData.narration,
            }, { actor: voucherData.createdBy || 'admin' });
        }
        const queryRunner = this.dataSource.createQueryRunner();

        try {
            await queryRunner.connect();
            await queryRunner.startTransaction();

            this.logger.log(`Generating loan disbursement voucher: case ${(voucherData as any)?.loanCaseNo ?? (voucherData as any)?.loancaseno ?? '-'} by ${(voucherData as any)?.createdBy || 'SYSTEM'}`);

            // One pending voucher per loan case: the lock makes two requests for the same case wait for each other,
            // so they cannot both pass the "no pending voucher" check below (ES-319).
            await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`loan_voucher:${voucherData.loanCaseNo}`]);
            const pendingForCase = await queryRunner.query(
                `SELECT "voucherNumber" FROM vouchers WHERE "remarks" LIKE $1 AND status = 'PENDING' LIMIT 1`,
                [`LOAN_CASE:${voucherData.loanCaseNo}|%`],
            );
            if (pendingForCase.length > 0) {
                throw new BadRequestException(`Loan case ${voucherData.loanCaseNo} already has a pending voucher (${pendingForCase[0].voucherNumber}). Pass or reject it first.`);
            }

            // ES-633: the voucher carries the Day-End working date (or today's date when Day End > Date settings says
            // so for Loan Payment), like the legacy, not the clock of the moment. A closed day or year refuses it.
            const posting = await resolvePostingDate(queryRunner, 'LOAN_PAYMENT');
            await assertPostingDateOpen(queryRunner, posting.date);
            const postingDate = postingDateAsDate(posting.date);

            // 1. Validate loan case exists and is sanctioned (the voucher number is taken only after every check has passed, ES-634)
            const loanQuery = `
                SELECT loancaseno, mbno, sanctioned_amt, flg_sanctioned, flg_paid, loantype, purpose
                FROM loan_pending 
                WHERE loancaseno = $1 AND flg_sanctioned = 'Y' AND flg_paid = 'N'
            `;

            const loanResult = await queryRunner.query(loanQuery, [voucherData.loanCaseNo]);
            if (loanResult.length === 0) {
                throw new BadRequestException('Loan case not found or not sanctioned or already disbursed');
            }
            const loan = loanResult[0];

            // 3. Insert into standard 'vouchers' table
            // We store the loan case number in the remarks field as a searchable tag
            const voucherHeaderQuery = `
                INSERT INTO vouchers (
                    "id", "voucherNumber", "voucherDate", "voucherType", "totalAmount", 
                    "description", "memberId", "payeeName", "status", "remarks", "createdAt",
                    "bankName", "chequeNumber", "chequeDate"
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            `;
            // ES-630: a loan paid by bank must say which bank account (head) it leaves from; Pass credits that head, not cash.
            const paidByBank = String(voucherData.paymentMode || '').toUpperCase() === 'BANK';
            const bankHead = paidByBank ? String(voucherData.bankName || voucherData.bankCode || '').trim() : '';
            if (paidByBank && !bankHead) {
                throw new BadRequestException('A loan paid by bank needs the bank account (bank head) it is paid from.');
            }
            if (paidByBank) await assertBankHead(queryRunner, bankHead); // ES-814: same class, the payout must leave from a real bank head

            // The voucher pays the sanctioned amount; a client amount may only be lower, never more than sanctioned (ES-319)
            const sanctioned = round2(parseFloat(loan.sanctioned_amt.toString().replace(/[^0-9.-]+/g, "")));
            let totalAmount = sanctioned;
            if (voucherData.actualAmount !== undefined && voucherData.actualAmount !== null && voucherData.actualAmount !== '') {
                const actual = Number(voucherData.actualAmount);
                if (!Number.isFinite(actual) || actual <= 0 || actual > sanctioned) {
                    throw new BadRequestException(`Voucher amount must be greater than 0 and not more than the sanctioned amount ${sanctioned}.`);
                }
                totalAmount = round2(actual);
            }
            // ES-799: the head a loan is debited to comes from the loan type, never from the client. A Payment (loan) line may
            // only carry that head (or none, it is filled in); a Receipt line (fee / share / RD deduction) must be a real
            // head and can never be a loan-account head (it would quietly credit, i.e. reduce, the loan).
            const loanHead = principalHeadForLoanType(loan.loantype);
            let stagedBreakdown: any[] = Array.isArray(voucherData.breakdown) ? voucherData.breakdown : [];
            if (Array.isArray(voucherData.breakdown) && voucherData.breakdown.length > 0) {
                const isReceiptLine = (e: any) => /^r/i.test(String(e?.rp ?? e?.type ?? '').trim());
                const receiptHeads = new Set<string>();
                stagedBreakdown = voucherData.breakdown.map((e: any) => {
                    const code = String(e?.code ?? '').trim().toUpperCase();
                    if (isReceiptLine(e)) {
                        if (!code) throw new BadRequestException('Every Receipt (deduction) line needs its head code.');
                        if (code === REGULAR_LOAN_HEAD || code === EMERGENCY_LOAN_HEAD) {
                            throw new BadRequestException(`A Receipt line cannot use the loan account head ${code}.`);
                        }
                        receiptHeads.add(code);
                        return e;
                    }
                    const wrongHead = wrongLoanLineHead(code, loan.loantype);
                    if (wrongHead) {
                        throw new BadRequestException(
                            `The loan line of case ${voucherData.loanCaseNo} (${loan.loantype}) must be posted to the loan account head ${loanHead}, not ${wrongHead}.`);
                    }
                    return { ...e, code: loanHead };
                });
                if (receiptHeads.size > 0) {
                    const known = await queryRunner.query(
                        `SELECT UPPER(TRIM(code)) AS code FROM headmaster WHERE UPPER(TRIM(code)) = ANY($1::text[])`, [[...receiptHeads]]);
                    const knownCodes = new Set((known || []).map((r: any) => String(r.code)));
                    const unknown = [...receiptHeads].filter((c) => !knownCodes.has(c));
                    if (unknown.length > 0) {
                        throw new BadRequestException(`Unknown head code${unknown.length > 1 ? 's' : ''} on the voucher: ${unknown.join(', ')}.`);
                    }
                }
            }
            // ES-1099: a loan voucher without lines can never be passed (Pass refuses it), so it is refused here instead of using up a number
            if (!Array.isArray(voucherData.breakdown) || voucherData.breakdown.length === 0) {
                throw new BadRequestException('The loan voucher needs its breakdown lines (the loan payment and any deductions). Nothing was created.');
            }
            if (Array.isArray(voucherData.breakdown) && voucherData.breakdown.length > 0) {
                const lines = voucherData.breakdown.map((e: any) => Number(e.amount));
                if (lines.some((a: number) => !Number.isFinite(a) || a < 0)) {
                    throw new BadRequestException('Every breakdown line needs an amount of 0 or more.');
                }
                // ES-507: the voucher total is the NET paid out. The loan itself is a Payment line; the share / RD
                // shortfall and other deductions are Receipt lines (rp 'Receipt' / 'R') and must be subtracted, not added.
                // Before, a loan of 10,000 with two 500 deductions was compared as 11,000 against the net 9,000 and refused.
                const isReceiptLine = (e: any) => /^r/i.test(String(e?.rp ?? e?.type ?? '').trim());
                const linesTotal = round2(voucherData.breakdown.reduce(
                    (sum: number, e: any) => sum + (isReceiptLine(e) ? -Number(e.amount) : Number(e.amount)), 0));
                if (linesTotal !== totalAmount) {
                    throw new BadRequestException(`The breakdown lines add up to ${linesTotal}, but the voucher total is ${totalAmount}.`);
                }
            }
            // ES-634: every check above has passed, so only now is a voucher number used up. A voucher refused by
            // validation (not sanctioned, bank without an account, amount too high, breakdown not adding up) no longer
            // leaves a gap in the numbers.
            const voucherNumber = await this.sequenceGenerator.getNextVoucherNumber();
            const nextId = await this.getNextId(queryRunner, 'vouchers');

            await queryRunner.query(voucherHeaderQuery, [
                nextId,
                voucherNumber,
                postingDate,
                'PAYMENT',
                totalAmount,
                `Loan disbursement for case ${voucherData.loanCaseNo}`,
                loan.mbno,
                voucherData.payeeName || loan.member_name || '', // Note: payeeName might needs join or passed
                'PENDING',
                `LOAN_CASE:${voucherData.loanCaseNo}|PAY_MODE:${voucherData.paymentMode}${bankHead ? `|BANK:${bankHead}` : ''}`,
                new Date(),
                paidByBank ? bankHead : null,
                paidByBank ? (voucherData.chequeNo ? String(voucherData.chequeNo) : null) : null,
                paidByBank && voucherData.chequeDate ? voucherData.chequeDate : null,
            ]);

            // 4. Insert breakdown into 'transactions' table with pass_flag = 'N'
            if (stagedBreakdown.length > 0) {
                for (const entry of stagedBreakdown) {
                    const transNo = await this.getNextId(queryRunner, 'transactions');
                    const transQuery = `
                        INSERT INTO transactions (
                            trans_no, trans_type, trans_date, mbno, trans_amt, 
                            receipt_vchr_no, vchr_type, modeofpay, pass_flag, cashier_flag,
                            narration, code, cheq_amt, username
                        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                    `;
                    // ES-464: who staged the voucher (the signed-in user; the controller overrides any name from the client)
                    const stagedBy = String(voucherData.createdBy || 'SYSTEM').trim().slice(0, 50) || 'SYSTEM';

                    // ES-686: a Receipt line (share / RD shortfall, or a deduction such as an expense head) keeps its sign:
                    // 'R' = money taken from the loan amount, 'P' = money paid out. Pass posts them in opposite directions.
                    const isReceiptEntry = /^r/i.test(String(entry?.rp ?? entry?.type ?? '').trim());
                    await queryRunner.query(transQuery, [
                        transNo,
                        isReceiptEntry ? 'R' : 'P',
                        postingDate,
                        loan.mbno,
                        entry.amount,
                        voucherNumber,
                        'LD', // Loan Disbursement
                        voucherData.paymentMode === 'CASH' ? 'C' : 'B',
                        'N', // pass_flag
                        'N', // cashier_flag
                        `${entry.name} [Code: ${entry.code}]`,
                        entry.code || null,
                        0, // cheq_amt default
                        stagedBy
                    ]);
                }
            }

            await queryRunner.commitTransaction();
            this.logger.log(`Voucher ${voucherNumber} staged successfully in standard tables`);
            AuditLogService.record('VOUCHER_CREATED', String(voucherData.createdBy || 'SYSTEM'), `Loan disbursement voucher ${voucherNumber} staged`);

            return {
                success: true,
                message: 'Voucher generated and staged successfully',
                voucherNo: voucherNumber
            };

        } catch (error: any) {
            if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
            logCaught(this.logger, `Error generating voucher`, error);
            throw error instanceof HttpException ? error : new Error('Failed to generate voucher: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Helper to get next numeric ID for a table
     */
    private async getNextId(queryRunner: { query: (sql: string, params?: any[]) => Promise<any> }, tableName: string): Promise<number> {
        let idColumn = 'id';
        if (tableName === 'transactions') idColumn = 'trans_no';

        // On the voucher's own transaction, under a lock held until commit: two vouchers staged at the same
        // moment can not read the same MAX and get the same id (ES-413).
        await lockNextId(queryRunner, tableName, idColumn);
        const result = await queryRunner.query(`SELECT COALESCE(MAX(${idColumn}), 0) + 1 as next_id FROM ${tableName}`);
        return parseInt(result[0].next_id);
    }

    /**
     * Delete/Reject a pending voucher (only PENDING status)
     */
    async deleteVoucher(voucherNo: string, rejectedBy: string = 'system', reason?: string) {
        await ensureVoucherAuditTable(this.dataSource); // outside the transaction so the DDL commits on its own
        const queryRunner = this.dataSource.createQueryRunner();

        try {
            await queryRunner.connect();
            await queryRunner.startTransaction();

            this.logger.log(`Deleting pending voucher: ${voucherNo}`);

            // 1. Verify voucher exists and is PENDING
            const voucherResult = await queryRunner.query(
                // ES-821: locked like Pass does, so a Pass and a Reject on the same voucher wait for each other (one wins cleanly)
                `SELECT * FROM vouchers WHERE "voucherNumber" = $1 FOR UPDATE`, [voucherNo]
            );

            if (voucherResult.length === 0) {
                throw new NotFoundException(`Voucher ${voucherNo} not found`);
            }

            if (voucherResult[0].status !== 'PENDING') {
                throw new BadRequestException(`Cannot delete voucher ${voucherNo} - status is ${voucherResult[0].status}. Only PENDING vouchers can be deleted.`);
            }

            if (voucherResult[0].sourceModule === 'LOAN_REAGREEMENT') {
                await this.reagreementService.onVoucherRejected(queryRunner, voucherNo, { actor: rejectedBy || 'admin' });
            }
            // ES-556: a deleted early-closure voucher cancels the closure; the loan simply stays open.
            if (voucherResult[0].sourceModule === 'LOAN_EARLY_CLOSURE') {
                await queryRunner.query(
                    `UPDATE loan_early_closure_holds SET status = 'CANCELLED', cancelled_at = NOW() WHERE voucher_no = $1 AND status = 'PENDING'`,
                    [voucherNo]);
            }

            // ES-558: a deleted loan-repayment voucher cancels the repayment; nothing was posted.
            if (voucherResult[0].sourceModule === 'LOAN_REPAYMENT') {
                await queryRunner.query(
                    `UPDATE loan_repayment_holds SET status = 'CANCELLED', cancelled_at = NOW() WHERE voucher_no = $1 AND status = 'PENDING'`,
                    [voucherNo]);
            }

            // ES-635: keep a copy of the voucher and its staged lines: who rejected it, when and why.
            const staged = await queryRunner.query(
                `SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.trans_no), '[]'::jsonb) AS r FROM transactions t WHERE t.receipt_vchr_no = $1`, [voucherNo]);
            const header = voucherResult[0];
            await queryRunner.query(
                `INSERT INTO voucher_reversal_audit (voucher_no, voucher_type, voucher_date, total_amount, loan_case_no, reversed_by, reason, snapshot, action)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'REJECTED')`,
                [voucherNo, header.voucherType ?? null, header.voucherDate ?? null, header.totalAmount ?? null,
                 ((header.remarks || '').match(/LOAN_CASE:([^|]+)/) || [])[1] || null, rejectedBy,
                 reason ? String(reason).slice(0, 500) : null,
                 JSON.stringify({ voucher: header, transactions: staged[0]?.r ?? [] })]);

            // 2. Delete the staged transaction rows (nothing was posted, so nothing else moves)
            const deletedTrans = await queryRunner.query(
                `DELETE FROM transactions WHERE receipt_vchr_no = $1`, [voucherNo]
            );
            this.logger.log(`Deleted ${deletedTrans[1] || 0} transaction rows for ${voucherNo}`);

            // 3. Keep the voucher header as REJECTED (ES-635); it can no longer be passed and leaves the pending list.
            await queryRunner.query(
                `UPDATE vouchers SET status = 'REJECTED', "updatedAt" = NOW(),
                        remarks = COALESCE(remarks, '') || $2
                  WHERE "voucherNumber" = $1 AND status = 'PENDING'`, // ES-821: never overwrite a POSTED voucher
                [voucherNo, `|REJECTED_BY:${rejectedBy}|REJECTED_AT:${new Date().toISOString()}|${reason ? 'REJECT_REASON:' + String(reason).replace(/[|\r\n]/g, ' ').slice(0, 200) + '|' : ''}`]
            );

            await queryRunner.commitTransaction();
            this.logger.log(`Voucher ${voucherNo} deleted successfully`);
            AuditLogService.record('VOUCHER_REJECTED', String(rejectedBy || 'system'), `Voucher ${voucherNo} rejected/deleted${reason ? ': ' + String(reason).slice(0, 200) : ''}`);

            return { success: true, message: `Voucher ${voucherNo} rejected. It is kept as REJECTED and cannot be passed.` };

        } catch (error: any) {
            if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
            logCaught(this.logger, `Error deleting voucher`, error);
            throw error instanceof HttpException ? error : new Error('Failed to delete voucher: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * ES-635: the vouchers that were rejected in Pass Transactions, newest first (from the audit copy).
     */
    async getRejectedVouchers(limit = 200) {
        await ensureVoucherAuditTable(this.dataSource);
        const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
        const rows = await this.dataSource.query(
            `SELECT voucher_no, voucher_type, voucher_date, total_amount, loan_case_no, reversed_by AS rejected_by,
                    reversed_at AS rejected_at, reason,
                    snapshot->'voucher'->>'memberId' AS member_no,
                    snapshot->'voucher'->>'description' AS description,
                    jsonb_array_length(COALESCE(snapshot->'transactions', '[]'::jsonb)) AS line_count
               FROM voucher_reversal_audit
              WHERE action = 'REJECTED'
              ORDER BY reversed_at DESC
              LIMIT $1`, [n]);
        return rows.map((r: any) => ({
            voucherNo: r.voucher_no, voucherType: r.voucher_type, voucherDate: r.voucher_date,
            amount: Number(r.total_amount || 0), loanCaseNo: r.loan_case_no || '', memberNo: r.member_no || '',
            description: r.description || '', rejectedBy: r.rejected_by, rejectedAt: r.rejected_at,
            reason: r.reason || '', lineCount: Number(r.line_count || 0),
        }));
    }

    /**
     * Get pending vouchers ready for Pass Transaction
     */
    async getPendingVouchers() {
        try {
            const query = `
                SELECT 
                    v.*,
                    m.f_name, m.m_name, m.l_name
                FROM vouchers v
                LEFT JOIN member_master m ON v."memberId" = m.mbno
                WHERE v.status = 'PENDING'
                  AND COALESCE(v.remarks, '') NOT LIKE '%|SIGN:PENDING%'  -- ES-612: unsigned payment vouchers wait in Voucher Payment
                ORDER BY v."createdAt" DESC
            `;

            const result = await this.dataSource.query(query);

            const vouchersWithDetails = [];
            for (const row of result) {
                // Extract loan case no from remarks
                const remarksMatch = (row.remarks || '').match(/LOAN_CASE:([^|]+)/);
                const loanCaseNo = remarksMatch ? remarksMatch[1] : '';

                let loanType = 'GENERAL';
                if (loanCaseNo) {
                    const lp = await this.dataSource.query(`SELECT loantype FROM loan_pending WHERE loancaseno::text = $1`, [loanCaseNo]);
                    if (lp.length > 0) loanType = lp[0].loantype;
                }

                // Fetch details from transactions table
                const transQuery = `SELECT * FROM transactions WHERE receipt_vchr_no = $1 AND pass_flag = 'N'`;
                const trans = await this.dataSource.query(transQuery, [row.voucherNumber]);
                const codes = Array.from(new Set(trans.map((t: any) => String(t.code || '')).filter(Boolean)));
                const headNames = new Map<string, string>();
                if (codes.length > 0) {
                    const heads = await this.dataSource.query(`SELECT code, head_name FROM headmaster WHERE code = ANY($1)`, [codes]);
                    for (const h of heads) headNames.set(String(h.code), String(h.head_name || ''));
                }

                let reagreement: any = null;
                if (row.sourceModule === 'LOAN_REAGREEMENT' && row.sourceId) {
                    reagreement = await this.reagreementService.getById(row.sourceId).catch(() => null);
                }

                vouchersWithDetails.push({
                    id: row.id,
                    voucherNo: row.voucherNumber,
                    memberNo: row.memberId,
                    memberName: [row.f_name, row.m_name, row.l_name].map((n: any) => (n || '').toString().trim()).filter(Boolean).join(' '),
                    amount: parseFloat(row.totalAmount),
                    vchrType: reagreement ? 'Loan Re-agreement' : (row.sourceModule === 'LOAN_EARLY_CLOSURE' ? 'Loan Early Closure' : (row.sourceModule === 'LOAN_REPAYMENT' ? 'Loan Repayment' : (row.voucherType || 'Loan Disbursement'))),
                    loanType: reagreement ? reagreement.loantype : loanType,
                    kind: reagreement ? 'REAGREEMENT' : (row.sourceModule === 'LOAN_EARLY_CLOSURE' ? 'EARLY_CLOSURE' : (row.sourceModule === 'LOAN_REPAYMENT' ? 'REPAYMENT' : 'VOUCHER')),
                    reagreement,
                    status: row.status,
                    narration: row.description,
                    loanCaseNo: reagreement ? reagreement.newLoanCaseNo : (row.sourceModule === 'LOAN_EARLY_CLOSURE' ? ((row.remarks || '').match(/ECASE:([^|]+)/)?.[1] || '') : (row.sourceModule === 'LOAN_REPAYMENT' ? ((row.remarks || '').match(/RCASE:([^|]+)/)?.[1] || '') : loanCaseNo)),
                    paymentMode: row.bankName || row.chequeNumber ? 'bank' : 'cash',
                    chequeNo: row.chequeNumber,
                    chequeDate: row.chequeDate,
                    bankName: row.bankName,
                    createdDate: row.createdAt,
                    breakdown: trans.map((t: any, idx: number) => ({
                        srNo: (idx + 1).toString(),
                        code: t.code || '',
                        name: t.narration || t.particulars,
                        // ES-512: what the approver needs to see before Pass: head name, transaction no., type, account
                        headName: headNames.get(String(t.code || '')) || '',
                        trNo: t.trans_no != null ? String(t.trans_no) : '',
                        transType: t.trans_type || '',
                        accNo: t.acc_no != null ? String(t.acc_no) : '',
                        accType: t.acc_type || '',
                        // Journal vouchers carry a member per line (the header only has the first one); screens that
                        // reload a voucher's lines (Journal / Transfer Entry) need it
                        mbno: t.mbno != null ? String(t.mbno) : '',
                        rp: (reagreement || String(row.voucherType || '').toUpperCase() === 'RECEIPT') ? 'R' : 'P',
                        amount: parseFloat(t.trans_amt)
                    }))
                });
            }

            return vouchersWithDetails;

        } catch (error: any) {
            logCaught(this.logger, `Error fetching pending vouchers`, error);
            throw new Error('Failed to fetch pending vouchers: ' + error.message);
        }
    }

    async getVoucherDetails(voucherNo: string) {
        // Implement if needed for specific view, similar to getPendingVouchers item fetch
        const pending = await this.getPendingVouchers();
        const found = pending.find(v => v.voucherNo === voucherNo);
        // ES-940: an unknown (or already passed) voucher is 404, not a 200 with null
        if (!found) throw new NotFoundException(`Voucher ${voucherNo} not found among the pending vouchers`);
        return found;
    }
}
