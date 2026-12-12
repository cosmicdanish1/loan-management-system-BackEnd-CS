import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { ensureChangeAuditTable, writeChangeAudit } from '../../shared/utils/change-audit';
import { lockLedgerIds, lockNextId } from '../../shared/utils/ledger-lock';
import { assertPostingDateOpen, resolvePostingDate } from '../../shared/utils/posting-date';
import { generateVoucherNo } from '../../shared/utils/voucher-utils';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { FinancialYear } from '../entities/financial-year.entity';
import { isDebitNormal } from '../../shared/utils/balance-direction';

// Heads with an Income/Expense pflag that must never participate in the P&L
// Year End profit calculation or the Income/Expense zero-out. Confirmed with
// the user (2026-08-23) after live testing surfaced E1030 "NET PROFIT": a
// pflag='E' head with zero ledger activity ever, whose stale ₹1.40 crore
// balance exactly duplicates the properly-recorded L1044 "NET PROFIT
// F.Y.2018-2019" liability head — a legacy P&L-report formatting artifact,
// not a real transactional expense. Without this exclusion it silently
// swallowed most of the real profit and would have been zeroed with no
// way to recover it.
const PL_YEAR_END_EXCLUDED_HEAD_CODES = ['E1030'];

@Injectable()
export class FinancialYearService {
    private readonly logger = new Logger(FinancialYearService.name);

    constructor(
        @InjectRepository(FinancialYear)
        private financialYearRepository: Repository<FinancialYear>,
        private dataSource: DataSource,
    ) { }

    async getFinancialYears(): Promise<FinancialYear[]> {
        return this.financialYearRepository.find({
            order: { yearCode: 'DESC' },
        });
    }

    /**
     * Creates a financial year. `yearend` starts out completely empty in a
     * fresh install and nothing else in the app can create the first row —
     * performPLYearEndProcess only ever derives the *next* year's dates from
     * an *existing* current year, so there was no bootstrap path at all.
     * This is that path, for both genesis and any later gap-year creation.
     */
    async createFinancialYear(startDate: string, endDate: string, username: string): Promise<FinancialYear> {
        const start = new Date(startDate);
        const end = new Date(endDate);

        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
            throw new BadRequestException('Start date and end date must be valid dates.');
        }
        if (start >= end) {
            throw new BadRequestException('Start date must be before end date.');
        }
        // ES-401: a financial year runs about 12 months. A 10-year "year" or a few days would break every year-end report,
        // so the length (first to last day, inclusive) must be 28 to 367 days.
        const lengthDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
        if (lengthDays > 367) {
            throw new BadRequestException(`A financial year cannot be longer than one year (this period is ${lengthDays} days).`);
        }
        if (lengthDays < 28) {
            throw new BadRequestException(`A financial year cannot be only ${lengthDays} day(s) long.`);
        }

        // Guard against overlapping an existing year — this table isn't append-only
        // by date, so a bad genesis entry would otherwise silently double-book a period.
        const overlapping = await this.financialYearRepository
            .createQueryBuilder('fy')
            .where('fy.startDate <= :end AND fy.endDate >= :start', { start, end })
            .getOne();
        if (overlapping) {
            throw new BadRequestException(
                `The selected period overlaps with existing Financial Year ${overlapping.yearCode} ` +
                `(${overlapping.startDate.toISOString().slice(0, 10)} to ${overlapping.endDate.toISOString().slice(0, 10)}).`,
            );
        }

        const lastYear = await this.financialYearRepository.find({ order: { yearCode: 'DESC' }, take: 1 });
        // ES-775: after the first year, every new year is a full year (360 to 367 days) and starts the day after the
        // last one ends; a 1-month year or a one-year gap leaves the books with no year to post into.
        const prev = lastYear[0]?.endDate ? new Date(lastYear[0].endDate) : null;
        if (prev && !isNaN(prev.getTime())) {
            if (lengthDays < 360) {
                throw new BadRequestException(`A new financial year must be a full year (360 to 367 days); this period is ${lengthDays} days.`);
            }
            const expectedStart = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate() + 1));
            const gapDays = Math.round((Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) - expectedStart.getTime()) / 86400000);
            if (gapDays !== 0) {
                throw new BadRequestException(`The new year must start on ${expectedStart.toISOString().slice(0, 10)}, the day after Financial Year ${lastYear[0].yearCode} ends (it starts ${Math.abs(gapDays)} day(s) ${gapDays > 0 ? 'later' : 'earlier'}).`);
            }
        }
        const nextYearCode = lastYear.length > 0 ? lastYear[0].yearCode + 1 : 1;

        const fy = this.financialYearRepository.create({
            yearCode: nextYearCode,
            startDate: start,
            endDate: end,
            username,
        });
        const saved = await this.financialYearRepository.save(fy);

        this.logger.log(`Financial Year ${nextYearCode} created (${startDate} to ${endDate}) by ${username}`);
        return saved;
    }

    /**
     * Admin cleanup for a mistakenly-created year — refuses if closed (never
     * force-able, closing is meant to be final). If Transfer Entries has
     * already archived into it, refuses unless `force` is set, in which case
     * the archive tables (yearend_head/yearend_member/bankopbal) are cleared
     * too — a legitimate "redo transfer entries from scratch" path, not just
     * a one-off escape hatch.
     */
    async deleteFinancialYear(yearCode: number, force = false): Promise<{ message: string }> {
        const fy = await this.getFinancialYear(yearCode);

        if (fy.closedAt) {
            throw new BadRequestException(`Financial Year ${yearCode} is closed and cannot be deleted.`);
        }

        const archived = await this.dataSource.query(
            `SELECT COUNT(*) as cnt FROM yearend_head WHERE yearcode = $1`, [yearCode]
        );
        const hasArchive = parseInt(archived[0]?.cnt || '0') > 0;
        if (hasArchive && !force) {
            throw new BadRequestException(`Financial Year ${yearCode} already has archived closing entries. Pass force=true to delete anyway.`);
        }

        // ES-459: the forced delete was four separate statements with no lock — a year-end run in between could
        // be half-deleted. Now one transaction under the same lock as the year-end run, closed state re-read inside.
        const qr = this.dataSource.createQueryRunner();
        await qr.connect();
        await qr.startTransaction();
        try {
            await qr.query(`SELECT pg_advisory_xact_lock(hashtext('yearend.close'))`);
            const cur = await qr.query(`SELECT closed_at FROM yearend WHERE yearcode = $1`, [yearCode]);
            if (cur[0]?.closed_at) {
                throw new BadRequestException(`Financial Year ${yearCode} is closed and cannot be deleted.`);
            }
            if (hasArchive) {
                await qr.query(`DELETE FROM yearend_head WHERE yearcode = $1`, [yearCode]);
                await qr.query(`DELETE FROM yearend_member WHERE yearcode = $1`, [yearCode]);
                await qr.query(`DELETE FROM bankopbal WHERE fycode = $1`, [yearCode]);
            }
            await qr.query(`DELETE FROM yearend WHERE yearcode = $1`, [yearCode]);
            await qr.commitTransaction();
        } catch (e) {
            await qr.rollbackTransaction();
            throw e;
        } finally {
            await qr.release();
        }
        return { message: `Financial Year ${yearCode} deleted.` };
    }

    async getFinancialYear(yearCode: number): Promise<FinancialYear> {
        const fy = await this.financialYearRepository.findOne({
            where: { yearCode },
        });

        if (!fy) {
            throw new NotFoundException(`Financial Year with code '${yearCode}' not found`);
        }

        return fy;
    }

    async getCurrentFinancialYear(): Promise<FinancialYear | null> {
        const now = new Date();
        return this.financialYearRepository.createQueryBuilder('fy')
            .where('fy.startDate <= :now AND fy.endDate >= :now', { now })
            .getOne();
    }

    /**
     * F6: Archive all head and member balances to yearend_head / yearend_member
     * Must run BEFORE performPLYearEndProcess (F7)
     */
    async initiateTransfer(yearCode: number, username: string): Promise<{ message: string }> {
        // ES-771: without a year code the transfer archived balances under a NULL year
        if (!Number.isInteger(yearCode) || yearCode < 1) throw new BadRequestException('yearCode is required and must be a whole number');
        const fy = await this.getFinancialYear(yearCode);
        // ES-401: the transfer rewrites the archived closing balances of the year, so a year that is already closed
        // (locked) must not be transferred again
        if (fy.closedAt) {
            throw new BadRequestException(`Financial Year ${yearCode} is already closed and cannot be transferred again.`);
        }
        this.logger.log(`Initiating year-end transfer for FY ${yearCode} by ${username}`);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // Calculate closing balance for each head using pflag-aware direction
            const headBalances = await queryRunner.query(`
                SELECT
                    hm.code as head_code,
                    hm.parent_code,
                    hm.pflag,
                    COALESCE(hm.op_bal, 0) as op_bal,
                    COALESCE(SUM(CASE WHEN l.trans_type = 'DR' THEN l.trans_amt::numeric ELSE 0 END), 0) as total_dr,
                    COALESCE(SUM(CASE WHEN l.trans_type = 'CR' THEN l.trans_amt::numeric ELSE 0 END), 0) as total_cr
                FROM headmaster hm
                LEFT JOIN ledger l ON l.code = hm.code
                    AND l.trans_date >= $1::timestamp AND l.trans_date <= $2::timestamp
                GROUP BY hm.code, hm.parent_code, hm.pflag, hm.op_bal
            `, [fy.startDate, fy.endDate]);

            // Idempotent: clear previous archive for this yearcode
            await queryRunner.query(`DELETE FROM yearend_head WHERE yearcode = $1`, [yearCode]);
            await queryRunner.query(`DELETE FROM yearend_member WHERE yearcode = $1`, [yearCode]);

            // Insert closing balances into yearend_head
            for (const head of headBalances) {
                const opBal = parseFloat(head.op_bal) || 0;
                const dr = parseFloat(head.total_dr) || 0;
                const cr = parseFloat(head.total_cr) || 0;

                let closingBal: number;
                if (isDebitNormal(head.pflag)) {
                    closingBal = opBal + dr - cr;
                } else {
                    closingBal = opBal + cr - dr;
                }

                await queryRunner.query(
                    `INSERT INTO yearend_head (yearcode, head_code, parent_code, closing_bal)
                     VALUES ($1, $2, $3, ROUND($4::numeric, 2))`,
                    [yearCode, head.head_code, head.parent_code, closingBal]
                );
            }

            let memberEntriesWritten = 0;

            // Archive member balances from loan_master (grouped by loantype)
            const loanBalances = await queryRunner.query(`
                SELECT loantype as acc_type, mbno::text as mbno, SUM(balance) as balance
                FROM loan_master WHERE balance > 0
                GROUP BY loantype, mbno
            `);

            for (const row of loanBalances) {
                await queryRunner.query(
                    `INSERT INTO yearend_member (yearcode, acc_type, mbno, balance)
                     VALUES ($1, $2, $3, ROUND($4::numeric, 2))`,
                    [yearCode, row.acc_type, row.mbno, parseFloat(row.balance) || 0]
                );
                memberEntriesWritten++;
            }

            // Archive member fund balances (CD, MD, MD1, Share) as at the year end, from the ledger.
            // ES-872: this used to read fundsmaster opening balance + the MONTHLY instalment (cdamt / mdamt / shareamt),
            // which is not the member's balance. These heads are credit-normal: balance = credits - debits up to the
            // year-end date, per member and per head.
            const fundBalances = await queryRunner.query(`
                SELECT l.mbno::text AS mbno,
                    SUM(CASE WHEN l.code = 'L1004' THEN (CASE WHEN l.trans_type = 'CR' THEN 1 ELSE -1 END) * l.trans_amt::numeric ELSE 0 END) as cd_bal,
                    SUM(CASE WHEN l.code = 'L1002' THEN (CASE WHEN l.trans_type = 'CR' THEN 1 ELSE -1 END) * l.trans_amt::numeric ELSE 0 END) as md_bal,
                    SUM(CASE WHEN l.code = 'L1045' THEN (CASE WHEN l.trans_type = 'CR' THEN 1 ELSE -1 END) * l.trans_amt::numeric ELSE 0 END) as md1_bal,
                    SUM(CASE WHEN l.code = 'L1001' THEN (CASE WHEN l.trans_type = 'CR' THEN 1 ELSE -1 END) * l.trans_amt::numeric ELSE 0 END) as shr_bal
                FROM ledger l
                WHERE l.code IN ('L1004', 'L1002', 'L1045', 'L1001')
                  AND l.mbno IS NOT NULL AND l.mbno <> 0
                  AND l.trans_type IN ('CR', 'DR')
                  AND l.trans_date <= $1::timestamp
                GROUP BY l.mbno
            `, [fy.endDate]);

            for (const row of fundBalances) {
                const entries: Array<[string, number]> = [
                    ['CD', parseFloat(row.cd_bal) || 0],
                    ['MD', parseFloat(row.md_bal) || 0],
                    ['MD1', parseFloat(row.md1_bal) || 0],
                    ['SHR', parseFloat(row.shr_bal) || 0],
                ];
                for (const [accType, amount] of entries) {
                    if (amount === 0) continue;
                    await queryRunner.query(
                        `INSERT INTO yearend_member (yearcode, acc_type, mbno, balance) VALUES ($1, $2, $3, ROUND($4::numeric, 2))`,
                        [yearCode, accType, row.mbno, amount]
                    );
                    memberEntriesWritten++;
                }
            }

            // Archive member savings (SB) balances — one member can hold several
            // sbmaster accounts, so aggregate to a single per-member balance like
            // the loan/fund archives above. Was previously omitted entirely: the
            // year-end snapshot silently excluded a whole account category.
            const sbBalances = await queryRunner.query(`
                SELECT mbno::text, SUM(balance) as sb_bal
                FROM sbmaster
                GROUP BY mbno
                HAVING SUM(balance) <> 0
            `);

            for (const row of sbBalances) {
                await queryRunner.query(
                    `INSERT INTO yearend_member (yearcode, acc_type, mbno, balance) VALUES ($1, 'SB', $2, ROUND($3::numeric, 2))`,
                    [yearCode, row.mbno, parseFloat(row.sb_bal) || 0]
                );
                memberEntriesWritten++;
            }

            // Also populate bankopbal for backward compatibility
            await queryRunner.query(`DELETE FROM bankopbal WHERE fycode = $1`, [yearCode]);
            // BUG FIX: $1 was reused for two columns of different types
            // (bankopbal.fycode is integer, yearend_head.yearcode is numeric) —
            // Postgres can't deduce one consistent type for a single placeholder
            // used both ways, so this always failed ("inconsistent types deduced
            // for parameter $1"). Confirmed live — this was never reachable
            // before now since yearend had zero rows until this session.
            //
            // BUG FIX: trfid has no uniqueness constraint and ROW_NUMBER() always
            // restarted at 1, so a second year's transfer would mint trfid values
            // that collide with the first year's rows already sitting in the same
            // table. Offset by the current MAX(trfid) (advisory-locked against a
            // concurrent transfer, same pattern as the other MAX()+1 sites) so
            // every row gets a table-wide-unique id.
            await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext('bankopbal.trfid'))`);
            const trfidBase = await queryRunner.query(`SELECT COALESCE(MAX(trfid), 0) as max FROM bankopbal`);
            const baseTrfid = parseInt(trfidBase[0]?.max || '0');
            await queryRunner.query(`
                INSERT INTO bankopbal (trfid, fycode, headcode, parentcode, closingbalance)
                SELECT ROW_NUMBER() OVER (ORDER BY head_code) + $1, $2, head_code, parent_code, closing_bal
                FROM yearend_head WHERE yearcode = $3
            `, [baseTrfid, yearCode, yearCode]);

            await queryRunner.commitTransaction();

            const headCount = headBalances.length;
            this.logger.log(`Year-end transfer complete: ${headCount} heads, ${memberEntriesWritten} member balance entries archived`);

            return {
                message: `Year-end transfer for FY ${yearCode} completed. Archived ${headCount} head balances and ${memberEntriesWritten} member balances.`
            };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            this.logger.error('Year-end transfer failed', error);
            throw new BadRequestException('Year-end transfer failed: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    async performBalanceTransfer(transferData: any, username: string): Promise<{ success: boolean; message: string }> {
        const { fromAccount, toAccount, description, transferDate } = transferData;
        // Validate BEFORE anything is written: zero / negative / non-numeric amounts and a transfer from an
        // account to itself used to post (a "-50" transfer simply reversed the two legs).
        const amount = Math.round(Number(transferData?.amount) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new BadRequestException('Balance transfer failed: amount must be a number greater than zero');
        }
        // ES-357: one crore or more is not posted silently; the caller has to confirm it explicitly
        const LARGE_TRANSFER = 10_000_000;
        if (amount >= LARGE_TRANSFER && transferData?.confirmLargeAmount !== true) {
            throw new BadRequestException(
                `Balance transfer failed: an amount of ${amount} (one crore or more) needs confirmation. Send confirmLargeAmount: true to post it.`,
            );
        }
        if (!fromAccount || !toAccount) {
            throw new BadRequestException('Balance transfer failed: both From and To accounts are required');
        }
        if (String(fromAccount).trim() === String(toAccount).trim()) {
            throw new BadRequestException('Balance transfer failed: From and To accounts must be different');
        }
        const parsedDate = transferDate ? new Date(transferDate) : new Date();
        if (isNaN(parsedDate.getTime())) {
            throw new BadRequestException('Balance transfer failed: transfer date is not a valid date');
        }
        // ES-998: a given date is taken as a plain YYYY-MM-DD day; without one the Day-End working date is used (not the PC clock)
        const givenDay = transferDate ? String(transferDate).slice(0, 10) : '';
        if (transferDate && !/^\d{4}-\d{2}-\d{2}$/.test(givenDay)) {
            throw new BadRequestException('Balance transfer failed: transfer date must be YYYY-MM-DD');
        }

        this.logger.log(`Performing balance transfer from ${fromAccount} to ${toAccount} of amount ${amount} by ${username}`);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            const postingDay = givenDay || (await resolvePostingDate(queryRunner, 'FIN_YEAR_BALANCE_TRANSFER')).date;
            // ES-998: a closed Day-End day or a closed financial year cannot receive the transfer
            await assertPostingDateOpen(queryRunner, postingDay);
            const fromHead = await queryRunner.query(`SELECT code, head_name FROM headmaster WHERE code = $1`, [fromAccount]);
            const toHead = await queryRunner.query(`SELECT code, head_name FROM headmaster WHERE code = $1`, [toAccount]);

            if (fromHead.length === 0) throw new BadRequestException(`Account ${fromAccount} not found`);
            if (toHead.length === 0) throw new BadRequestException(`Account ${toAccount} not found`);
            // Only posting heads can be transferred between: not group headers (pflag 'R') and not heads that
            // have child heads (their balance is the sum of the children).
            for (const code of [fromAccount, toAccount]) {
                const g = await queryRunner.query(
                    `SELECT (COALESCE(pflag, '') = 'R') AS is_root,
                            EXISTS (SELECT 1 FROM headmaster c WHERE c.parent_code = h.code) AS has_children
                       FROM headmaster h WHERE h.code = $1`, [code]);
                if (g[0]?.is_root || g[0]?.has_children) {
                    throw new BadRequestException(`Account ${code} is a group head; pick a posting account under it`);
                }
            }

            // BUG FIX: advisory lock guards both id generations below against the
            // same MAX(id)+1 race already tracked as a systemic issue elsewhere
            // (loan/utilities/interest services) — fixed here since this function
            // was being rewritten anyway to fix the ledgerid crash below.
            await lockLedgerIds(queryRunner); // ES-445 / ES-497: the one shared ledger id lock, taken BEFORE the first MAX() read

            const maxResult = await queryRunner.query(`SELECT COALESCE(MAX(trans_no::bigint), 0) + 1 as next FROM ledger`);
            let nextNo = parseInt(maxResult[0]?.next || '1');

            // BUG FIX: ledger.ledgerid is NOT NULL with no default/sequence — this
            // raw INSERT never included it, so every balance transfer crashed
            // ("null value in column ledgerid violates not-null constraint").
            // Confirmed live before this fix.
            const ledgerIdResult = await queryRunner.query(`SELECT COALESCE(MAX(ledgerid), 0) + 1 as next FROM ledger`);
            let nextLedgerId = parseInt(ledgerIdResult[0]?.next || '1');

            // ES-998: one voucher number and one trans_no for both legs, and a voucher header, so the transfer can be shown
            const voucherNo = await generateVoucherNo(queryRunner, 'J');

            await queryRunner.query(`
                INSERT INTO ledger (ledgerid, trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type, trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance, narration, username)
                VALUES ($1, $2, $3::date, 'DR', $4, 0, 0, 'OTH', $5, $8, 'JV', 'T', 0, $6, $7)
            `, [nextLedgerId, nextNo, postingDay, fromAccount, amount, description || 'Balance Transfer', username, voucherNo]);

            await queryRunner.query(`
                INSERT INTO ledger (ledgerid, trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type, trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance, narration, username)
                VALUES ($1, $2, $3::date, 'CR', $4, 0, 0, 'OTH', $5, $8, 'JV', 'T', 0, $6, $7)
            `, [nextLedgerId + 1, nextNo, postingDay, toAccount, amount, description || 'Balance Transfer', username, voucherNo]);

            await lockNextId(queryRunner, 'vouchers', 'id');
            const vid = Number((await queryRunner.query(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM vouchers`))[0].n);
            await queryRunner.query(
                `INSERT INTO vouchers (id, "voucherNumber", "voucherDate", "voucherType", "totalAmount", description, "payeeName", status, remarks, "createdAt")
                 VALUES ($1, $2, $3::date, 'JOURNAL', $4, $5, '', 'POSTED', 'FY_BALANCE_TRANSFER', NOW())`,
                [vid, voucherNo, postingDay, amount, `Balance transfer ${fromAccount} to ${toAccount}`.slice(0, 250)],
            );

            await queryRunner.commitTransaction();
            return { success: true, message: `Balance of ${amount} transferred from ${fromAccount} to ${toAccount} successfully.` };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            throw new BadRequestException('Balance transfer failed: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    async closeFinancialYear(yearCode: number, username: string): Promise<{ message: string }> {
        const fy = await this.getFinancialYear(yearCode);

        if (fy.closedAt) {
            throw new BadRequestException(`Financial Year ${yearCode} is already closed (closed at ${fy.closedAt.toISOString()}).`);
        }

        // ES-459: close only if still open, in one statement (two parallel calls can no longer both stamp closed_at)
        const closed = await this.dataSource.query(
            `UPDATE yearend SET closed_at = NOW(), username = $1 WHERE yearcode = $2 AND closed_at IS NULL RETURNING yearcode`,
            [username, yearCode],
        );
        if (!closed || (Array.isArray(closed[0]) ? closed[0].length === 0 : closed.length === 0)) {
            throw new BadRequestException(`Financial Year ${yearCode} is already closed.`);
        }

        this.logger.log(`Financial Year ${yearCode} closed by ${username}`);
        return { message: `Financial Year ${yearCode} has been formally closed.` };
    }

    /**
     * Preview of the closing entries F7 would post for a year, sourced from the
     * F6 archive (yearend_head) — read-only, no writes. Powers the P&L Year End
     * Process screen's review table before the user commits to Post.
     */
    async getClosingEntriesPreview(yearCode: number): Promise<{
        rows: { code: string; name: string; pflag: string; closingBal: number }[];
        totalIncome: number;
        totalExpense: number;
        netProfit: number;
        reserveHead: { code: string; name: string } | null;
    }> {
        const rows = await this.dataSource.query(`
            SELECT hm.code, hm.head_name, hm.pflag, yh.closing_bal
            FROM yearend_head yh
            JOIN headmaster hm ON hm.code = yh.head_code
            WHERE yh.yearcode = $1 AND hm.pflag IN ('I', 'E') AND yh.closing_bal <> 0
              AND hm.code <> ALL($2::text[])
            ORDER BY hm.pflag, hm.code
        `, [yearCode, PL_YEAR_END_EXCLUDED_HEAD_CODES]);

        const totals = await this.dataSource.query(`
            SELECT
                COALESCE(SUM(CASE WHEN hm.pflag = 'I' THEN yh.closing_bal ELSE 0 END), 0) as total_income,
                COALESCE(SUM(CASE WHEN hm.pflag = 'E' THEN yh.closing_bal ELSE 0 END), 0) as total_expense
            FROM yearend_head yh
            JOIN headmaster hm ON hm.code = yh.head_code
            WHERE yh.yearcode = $1 AND hm.code <> ALL($2::text[])
        `, [yearCode, PL_YEAR_END_EXCLUDED_HEAD_CODES]);

        // Same reserve head performPLYearEndProcess posts profit to — kept in sync
        // so the preview here never disagrees with what Post actually does.
        const RESERVE_FUND_HEAD_CODE = 'L1006';
        const reserveHead = await this.dataSource.query(
            `SELECT code, head_name FROM headmaster WHERE code = $1`, [RESERVE_FUND_HEAD_CODE]
        );

        const totalIncome = parseFloat(totals[0]?.total_income) || 0;
        const totalExpense = parseFloat(totals[0]?.total_expense) || 0;

        return {
            rows: rows.map((r: any) => ({
                code: r.code,
                name: r.head_name,
                pflag: r.pflag,
                closingBal: parseFloat(r.closing_bal) || 0,
            })),
            totalIncome,
            totalExpense,
            netProfit: Math.round((totalIncome - totalExpense) * 100) / 100,
            reserveHead: reserveHead[0] ? { code: reserveHead[0].code, name: reserveHead[0].head_name } : null,
        };
    }

    /**
     * F7: P&L Year-End — carry forward balances, calculate profit, zero out I/E
     * Prerequisite: initiateTransfer (F6) must have populated yearend_head
     */
    async performPLYearEndProcess(username: string, expectedYearCode?: number): Promise<{ success: boolean; message: string }> {
        this.logger.log(`Initiating P&L Year End Process by ${username}`);

        const currentFY = await this.getCurrentFinancialYear();
        if (!currentFY) {
            throw new BadRequestException('No active financial year found.');
        }
        const yearCode = currentFY.yearCode;
        if (expectedYearCode !== undefined && Number(expectedYearCode) !== Number(yearCode)) {
            throw new BadRequestException(`P&L Year End can only be run for the current open financial year (${yearCode}), not ${expectedYearCode}.`);
        }
        // A year that was already closed must not be processed again (a second run re-stamped closed_at and
        // re-applied the carry-forward and profit).
        if (currentFY.closedAt) {
            throw new BadRequestException(
                `Financial Year ${yearCode} is already closed (${new Date(currentFY.closedAt).toISOString()}). P&L Year End can only be run once per year.`
            );
        }

        // Guard: yearend_head must be populated (F6 prerequisite)
        const archiveCheck = await this.dataSource.query(
            `SELECT COUNT(*) as cnt FROM yearend_head WHERE yearcode = $1`, [yearCode]
        );
        if (parseInt(archiveCheck[0]?.cnt || '0') === 0) {
            throw new BadRequestException(
                'Year-end head balances not found. Run "Transfer Entries for Closing" first before executing P&L Year End.'
            );
        }

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // ES-459: the "already closed" check above ran outside the transaction, so two parallel runs both passed it
            // and both carried the profit into L1006. Serialise year-end runs with a transaction lock, then re-read
            // closed_at under the lock: the second run waits, sees the year closed and stops.
            await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext('yearend.close'))`);
            const lockedFY = await queryRunner.query(`SELECT closed_at FROM yearend WHERE yearcode = $1`, [yearCode]);
            if (lockedFY[0]?.closed_at) {
                throw new BadRequestException(
                    `Financial Year ${yearCode} is already closed (${new Date(lockedFY[0].closed_at).toISOString()}). P&L Year End can only be run once per year.`
                );
            }

            // Step 1: Calculate Profit = SUM(Income closing) - SUM(Expense closing)
            // Excludes PL_YEAR_END_EXCLUDED_HEAD_CODES (see constant doc) — legacy
            // report-formatting heads with no real transactional activity that must
            // not be mistaken for this year's income/expense.
            const profitResult = await queryRunner.query(`
                SELECT
                    COALESCE(SUM(CASE WHEN hm.pflag = 'I' THEN yh.closing_bal ELSE 0 END), 0) as total_income,
                    COALESCE(SUM(CASE WHEN hm.pflag = 'E' THEN yh.closing_bal ELSE 0 END), 0) as total_expense
                FROM yearend_head yh
                JOIN headmaster hm ON hm.code = yh.head_code
                WHERE yh.yearcode = $1 AND hm.code <> ALL($2::text[])
            `, [yearCode, PL_YEAR_END_EXCLUDED_HEAD_CODES]);

            const totalIncome = parseFloat(profitResult[0]?.total_income) || 0;
            const totalExpense = parseFloat(profitResult[0]?.total_expense) || 0;
            const profit = Math.round((totalIncome - totalExpense) * 100) / 100;

            this.logger.log(`FY ${yearCode}: Income=${totalIncome}, Expense=${totalExpense}, Profit=${profit}`);

            // Step 2: Identify the Reserve Fund head that receives the year's profit.
            // BUG FIX: was `WHERE pflag = 'R' ORDER BY code LIMIT 1` — pflag='R' means
            // "root/group header" in this schema (matches A1000/E1000/I1000/L1000/M1000,
            // the five top-level group nodes), not "Reserve". That picked A1000 (ASSET
            // root) alphabetically and would have posted the whole year's profit onto
            // the asset-side group header. Legacy's own PL2BSAc config table (meant to
            // designate this head) is empty/unconfigured in production, so there's no
            // legacy value to inherit — using the real Reserve Fund head instead.
            const RESERVE_FUND_HEAD_CODE = 'L1006'; // RESERVE FUND
            const reserveHead = await queryRunner.query(
                `SELECT code FROM headmaster WHERE code = $1`, [RESERVE_FUND_HEAD_CODE]
            );
            if (reserveHead.length === 0) {
                throw new BadRequestException(
                    `Reserve Fund head (${RESERVE_FUND_HEAD_CODE}) not found in headmaster. Cannot post year-end profit.`
                );
            }
            const reserveCode = reserveHead[0].code;

            // ES-1031: remember every opening balance before the year end changes them, for the audit row
            const opBefore = await queryRunner.query(`SELECT code, op_bal::float AS op_bal FROM headmaster`);

            // Step 3: Carry forward A/L/R heads — set op_bal = closing_bal from yearend_head
            await queryRunner.query(`
                UPDATE headmaster hm
                SET op_bal = ROUND(yh.closing_bal::numeric, 2)
                FROM yearend_head yh
                WHERE yh.head_code = hm.code
                  AND yh.yearcode = $1
                  AND hm.pflag IN ('A', 'L', 'R')
            `, [yearCode]);

            // Step 4: Add profit to Reserve head
            if (reserveCode && profit !== 0) {
                await queryRunner.query(
                    `UPDATE headmaster SET op_bal = COALESCE(op_bal, 0) + $1 WHERE code = $2`,
                    [profit, reserveCode]
                );
                this.logger.log(`Added profit ${profit} to reserve head ${reserveCode}`);
            }

            // Step 5: Zero out Income and Expense heads for new year — excluded heads
            // are left untouched, same reasoning as Step 1.
            await queryRunner.query(
                `UPDATE headmaster SET op_bal = 0 WHERE pflag IN ('I', 'E') AND code <> ALL($1::text[])`,
                [PL_YEAR_END_EXCLUDED_HEAD_CODES]
            );

            // ES-1031: P&L Year End rewrites the opening balance of every head and adds the profit to the reserve; leave a trace
            try {
                await ensureChangeAuditTable(this.dataSource);
                const opAfter = await queryRunner.query(`SELECT code, op_bal::float AS op_bal FROM headmaster`);
                const was = new Map<string, number>(opBefore.map((r: any) => [String(r.code), Number(r.op_bal) || 0]));
                const changes = opAfter
                    .filter((r: any) => Math.abs((Number(r.op_bal) || 0) - (was.get(String(r.code)) ?? 0)) > 0.004)
                    .map((r: any) => ({ code: r.code, old: was.get(String(r.code)) ?? 0, new: Number(r.op_bal) || 0 }));
                await writeChangeAudit(queryRunner, {
                    action: 'PL_YEAR_END', changedBy: username, yearcode: yearCode, headCode: reserveCode,
                    newValue: { profit, totalIncome, totalExpense, changed: changes.length, changes: changes.slice(0, 500) },
                    note: changes.length > 500 ? `only the first 500 of ${changes.length} changes are listed` : undefined,
                });
            } catch (e: any) {
                this.logger.warn(`P&L Year End audit row not written: ${e?.message}`);
                throw e;
            }

            // Step 6: Create new financial year row (dates +1 year)
            const newYearCode = yearCode + 1;
            const existingNewFY = await queryRunner.query(
                `SELECT yearcode FROM yearend WHERE yearcode = $1`, [newYearCode]
            );

            if (existingNewFY.length === 0) {
                // BUG FIX: was shifting the *current* year's own start/end forward by
                // a year, which only stays gap-free if every FY happens to be exactly
                // 12 months. Legacy's Pr_YearEnd instead derives the new year from the
                // old year's END date (start = end+1 day, end = end+1 year), guaranteeing
                // the new year is always contiguous with no gap or overlap.
                const newStart = new Date(currentFY.endDate);
                newStart.setDate(newStart.getDate() + 1);
                const newEnd = new Date(currentFY.endDate);
                newEnd.setFullYear(newEnd.getFullYear() + 1);

                await queryRunner.query(
                    `INSERT INTO yearend (yearcode, start_date, end_date, username)
                     VALUES ($1, $2, $3, $4)`,
                    [newYearCode, newStart, newEnd, username]
                );
                this.logger.log(`Created new FY ${newYearCode}: ${newStart.toISOString()} to ${newEnd.toISOString()}`);
            }

            // Step 7: Mark current FY as closed
            await queryRunner.query(
                `UPDATE yearend SET closed_at = NOW(), username = $1 WHERE yearcode = $2`,
                [username, yearCode]
            );

            await queryRunner.commitTransaction();

            return {
                success: true,
                message: `P&L Year End completed for FY ${yearCode}. Profit: ${profit}. ` +
                    `Income/Expense heads zeroed. Asset/Liability/Reserve balances carried forward. ` +
                    `New FY ${newYearCode} created.`
            };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            this.logger.error('P&L Year End Process failed', error);
            if (error instanceof BadRequestException) throw error; // ES-459: keep the plain message (e.g. "already closed")
            throw new BadRequestException('P&L Year End failed: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }
}
