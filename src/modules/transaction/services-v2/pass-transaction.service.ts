import { RD_COUNTER_REMARKS, RD_WITHDRAWAL_REMARKS, undoRdVoucherEffects, reapplyRdVoucherEffects } from '../../rd/rd-voucher-effects';
import { assertRdDebitsKeepLien } from '../../shared/utils/rd-lien-guard';
import { AuditLogService } from '../../../common/logging/audit.service';
import { BadRequestException, HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ensureVoucherAuditTable } from '../../shared/utils/voucher-audit';
import { assertPostingDateOpen, getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { DataSource, QueryRunner } from 'typeorm';
import { SystemConfigService } from '../../admin/services/system-config.service';
import { calculateConstantEmi, firstDueMonthFromDisbursement, persistRbSchedule, round2, LoanRoundingMode, DEFAULT_SLOT1_START_DAY, DEFAULT_SLOT1_END_DAY } from '../../loan/services-v2/loan-rb-schedule.util';
import { LOAN_INTEREST_METHOD } from '../../loan/services-v2/loan-payment-model';
import { LoanEligibilityService } from '../../loan/services-v2/loan-eligibility.service';
import { LoanRepaymentService } from '../../loan/services-v2/loan-repayment.service';
import { LoanReagreementService } from '../../loan/services-v2/reagreement/loan-reagreement.service';
import { applyMemberBalanceLine } from './member-balance-line';
import { assertVoucherBalanced } from './voucher-balance-check';
import { EARLY_CLOSURE_SOURCE_MODULE, LoanEarlyClosureHoldService } from '../../loan/services-v2/early-closure/loan-early-closure-hold.service';
import { recordRdInstalmentFromDemand, RD_FROM_RECEIPT } from './rd-demand-instalment.util';
import { ensurePenalOverrideColumn } from '../../loan/services-v2/penal-override-column.util';
import { LOAN_REPAYMENT_SOURCE_MODULE, LoanRepaymentHoldService } from '../../loan/services-v2/repayment-hold/loan-repayment-hold.service';
import { RdBalanceEventsService } from '../../rd/services/rd-balance-events.service';
import { RdLienService } from '../../rd/services/rd-lien.service';
import { RdRulesService } from '../../rd/rd-rules.service';
import { isDebitNormal } from '../../shared/utils/balance-direction';
import { lockLedgerIds } from '../../shared/utils/ledger-lock';
import { formatDateForDB } from '../../shared/utils/date-utils';
import { MEMBER_BALANCE_TRANSFER_SOURCE_MODULE } from './member-balance-transfer.service';
import { ALL_LOAN_INTEREST_HEADS, interestHeadForLoanType, principalHeadForLoanType, wrongLoanLineHead } from '../../loan/loan-interest-heads';
import { assertCaseMembersUsable, activateBorrowerIfInactive } from '../../loan/loan-member-status';
import { logCaught } from '../../../common/logging/log-caught';
import { assertBankHead } from '../../loan/services-v2/loan-pending-voucher.util';

/**
 * Pass Transaction Service - Handles final posting of transactions.
 *
 * @version 2.1 - Refactored to use standard legacy tables (vouchers, transactions, ledger, tblcashbook)
 */
@Injectable()
export class PassTransactionService implements OnModuleInit {
    private readonly logger = new Logger('PassTransactionService');

    constructor(
        private readonly dataSource: DataSource,
        private readonly systemConfigService: SystemConfigService,
        private readonly loanEligibilityService: LoanEligibilityService,
        private readonly rdBalanceEventsService: RdBalanceEventsService,
        private readonly loanRepaymentService: LoanRepaymentService,
        // Optional only so existing maintenance scripts that build this service by hand (5 arguments) keep compiling;
        // Nest always injects it.
        private readonly reagreementService?: LoanReagreementService,
        // Same reason: only Loan Against RD (ELN) needs it, and Nest always injects it.
        private readonly rdLienService?: RdLienService,
        // ES-556: early-closure vouchers (held in Past Transaction). Optional for the same reason as the re-agreement service.
        private readonly earlyClosureHold?: LoanEarlyClosureHoldService,
        // ES-558: loan-repayment vouchers (held in Past Transaction). Optional for the same reason.
        private readonly repaymentHold?: LoanRepaymentHoldService,
    ) {
        if (this.earlyClosureHold) {
            // auto-pass on the awaited EMI goes through the real Pass so every guard applies
            LoanEarlyClosureHoldService.passTransactionProvider = () => (voucherNo: string, postedBy: string) => this.passTransaction(voucherNo, postedBy);
        }
    }

    async onModuleInit(): Promise<void> {
        await ensurePenalOverrideColumn(this.dataSource, this.logger); // ES-1001
    }

    /** Current financial year per the real yearend table, read within the
     *  caller's own transaction — same April-March convention the RD system
     *  uses everywhere else. */
    private async getCurrentYearcode(queryRunner: QueryRunner): Promise<number | null> {
        const rows = await queryRunner.query(
            // ES-615: the financial year of the Day-End working date (today's date when Day-End was never set up), not of the PC clock
            `SELECT yearcode FROM yearend WHERE start_date <= $1::date AND end_date >= $1::date LIMIT 1`,
            [(await getWorkingDateText(queryRunner)) ?? systemDateText()],
        );
        return rows[0] ? Number(rows[0].yearcode) : null;
    }

    /**
     * Direction for an INCREASE to the given head — 'DR' for a debit-normal
     * head (Asset/Expense), 'CR' for a credit-normal one (Liability/Income/
     * Reserve), per headmaster.pflag (same convention already relied on by
     * the General Ledger report's opening/closing-balance formula). Loan
     * disbursement always increases the loan-account head (a debit-normal
     * Asset) and, when withheld into RD/Share instead of cash, increases
     * those liability heads too — so this one lookup correctly drives both.
     */
    private async increaseDirection(queryRunner: QueryRunner, headCode: string): Promise<'DR' | 'CR'> {
        const rows = await queryRunner.query(`SELECT pflag FROM headmaster WHERE code = $1`, [headCode]);
        return isDebitNormal(rows[0]?.pflag) ? 'DR' : 'CR';
    }

    /**
     * Pass Transaction - Final Posting
     */
    /**
     * ES-577: raises the member's one RD/CD balance (member_balances.compulsory_deposit) by the RD shortfall withheld from
     * a loan, on the disbursement's own transaction. UPDATE ... RETURNING comes back as [rows, count] through TypeORM, so
     * both shapes are accepted; the INSERT is only a safeguard for a member with no balance row.
     */
    private async creditRdShortfallToBalance(queryRunner: { query: (sql: string, params?: any[]) => Promise<any> }, mbno: any, amount: number): Promise<void> {
        const raw = await queryRunner.query(
            `UPDATE member_balances SET compulsory_deposit = COALESCE(compulsory_deposit, 0) + $1
              WHERE mbno::numeric = $2::numeric RETURNING mbno`,
            [amount, mbno],
        );
        const updated: any[] = Array.isArray(raw?.[0]) ? raw[0] : (raw || []);
        if (updated.length === 0) {
            await queryRunner.query(`INSERT INTO member_balances (mbno, compulsory_deposit) VALUES ($1, $2)`, [mbno, amount]);
        }
    }

    async passTransaction(voucherNo: string, postedBy: string = 'admin') {
        const queryRunner = this.dataSource.createQueryRunner();

        try {
            await queryRunner.connect();
            await queryRunner.startTransaction();

            this.logger.log(`Starting Pass Transaction for voucher: ${voucherNo}`);

            // 1. Fetch voucher from header table.
            // ES-446: FOR UPDATE locks the voucher row, so a second Pass of the same voucher (double-click, retry, two
            // operators) waits here, then no longer finds it PENDING and is refused. Before, both read PENDING and both posted.
            const voucherQuery = `SELECT * FROM vouchers WHERE "voucherNumber" = $1 AND status = 'PENDING' FOR UPDATE`;
            const headerResult = await queryRunner.query(voucherQuery, [voucherNo]);
            if (headerResult.length === 0) {
                throw new BadRequestException('Voucher header not found or already posted');
            }
            const header = headerResult[0];
            // ES-612: a payment voucher is passed only after the cashier has completed it in Voucher Payment
            if (String(header.remarks || '').includes('|SIGN:PENDING')) {
                throw new BadRequestException(`Voucher ${voucherNo} has not been completed in Voucher Payment yet. Open Voucher Payment, choose cash or bank and save it first.`);
            }
            // ES-458: Pass posts on today's date; a closed day (Day-End done) or a closed financial year takes no postings
            // ES-615: a voucher with no date of its own is posted on the Day-End working date, never on the PC clock
            const fallbackDay = new Date(`${(await getWorkingDateText(queryRunner)) ?? systemDateText()}T00:00:00`);
            await assertPostingDateOpen(queryRunner, fallbackDay);

            // ES-630: like receipts, payments and journals, a loan disbursement is dated on its own voucher date (date only),
            // not on the moment it is passed. A voucher date that has been closed since is refused.
            let loanPostDate = fallbackDay;
            if (/LOAN_CASE:/.test(header.remarks || '') && header.voucherDate && !isNaN(new Date(header.voucherDate).getTime())) {
                loanPostDate = new Date(header.voucherDate);
                try {
                    await assertPostingDateOpen(queryRunner, loanPostDate);
                } catch (e: any) {
                    throw new BadRequestException(
                        `Voucher ${voucherNo} is dated ${formatDateForDB(loanPostDate)} and that day is closed. Reject (delete) it and enter it again on an open date.`);
                }
            }

            // 2. Determine if this is a Loan Disbursement or Generic Voucher
            const remarksMatch = (header.remarks || '').match(/LOAN_CASE:([^|]+)/);
            const isLoanVoucher = !!remarksMatch;
            // A loan re-agreement voucher is a RECEIPT (NR interest + penalty); it carries its own marker and
            // must never be mistaken for a disbursement, so it is routed first.
            const isReagreement = header.sourceModule === 'LOAN_REAGREEMENT' || /REAGREEMENT:\d+/.test(header.remarks || '');
            let reagreementSummary: any = null;
            let earlyClosureSummary: any = null;
            let repaymentSummary: any = null;
            const loanCaseNo = remarksMatch ? remarksMatch[1] : null;

            // 3. Fetch breakdown details from transactions table
            const detailsQuery = `SELECT * FROM transactions WHERE receipt_vchr_no = $1 AND pass_flag = 'N'`;
            const details = await queryRunner.query(detailsQuery, [voucherNo]);
            this.logger.log(`Found ${details.length} transaction details for voucher ${voucherNo}`);

            // 4. Next IDs for Ledger. ES-445: the shared ledger id lock must be taken BEFORE MAX() is read. ES-497: it is taken as
            // late as possible, right before the first ledger row is written, so a Pass does not block every other ledger
            // posting in the system while loan consolidation, schedule work and validation run. It is released at COMMIT / ROLLBACK.
            let nextLedgerId = 0;
            let nextTransNo = 0;
            let ledgerIdsTaken = false;
            const takeLedgerIds = async () => {
                if (ledgerIdsTaken) return;
                await lockLedgerIds(queryRunner);
                const maxLedgerIdResult = await queryRunner.query("SELECT COALESCE(MAX(ledgerid), 0) as max_id FROM ledger");
                nextLedgerId = parseInt(maxLedgerIdResult[0].max_id) + 1;
                const maxTransNoResult = await queryRunner.query("SELECT COALESCE(MAX(trans_no), 0) as max_no FROM ledger");
                nextTransNo = parseInt(maxTransNoResult[0].max_no) + 1;
                ledgerIdsTaken = true;
            };

            // ES-630: a loan disbursement paid by bank carries PAY_MODE:BANK|BANK:<head> in its remarks (no bank name / cheque on the header)
            const bankHeadFromRemarks = ((header.remarks || '').match(/\|BANK:([A-Za-z0-9]+)/) || [])[1] || null;
            const paidByBank = !!(header.bankName || header.chequeNumber) || /PAY_MODE:BANK/.test(header.remarks || '');
            const mode = paidByBank ? 'T' : 'C'; // T=Transfer, C=Cash

            const parseMoney = (val: any) => {
                if (!val) return 0;
                return parseFloat(val.toString().replace(/[^0-9.-]+/g, "")) || 0;
            };

            // Populated only when this disbursement consolidates one or more
            // existing same-type loans — returned to the caller so the Pass
            // Transactions screen can surface it explicitly instead of the
            // consolidation happening invisibly (previously nothing in the
            // response indicated it at all).
            let consolidationSummary: {
                newLoanCaseNo: string;
                memberNo: string;
                loanType: string;
                sanctionedAmount: number;
                existingOutstandingPrincipal: number;
                combinedPrincipal: number;
                oldClosureInterestTotal: number;
                disbursementDeductions: Array<{
                    code: string;
                    name: string;
                    amount: number;
                    kind: 'RD' | 'SHARE' | 'RD_NEGATIVE';
                }>;
                shareRdDeductionTotal: number;
                totalWithheld: number;
                netDisbursement: number;
                repaymentPlan: {
                    installments: number;
                    monthlyPrincipal: number;
                    monthlyInterest: number;
                    monthlyInstallment: number;
                    slot: number;
                    subSlot: 'EARLY_MONTH' | 'LATE_MONTH' | null;
                    interestDelayMonths: number;
                    firstDueDelayMonths: number;
                    delayMonths: number;
                };
                consolidatedCases: Array<{
                    loancaseno: string;
                    oldBalance: number;
                    nrInterest: number;
                    apInterest: number;
                    penalInterest: number;
                    closureInterest: number;
                }>;
            } | null = null;

            let receiptOnLoans: Array<{ loancaseno: string; principal: number; interest: number; excess: number }> | null = null; // ES-551

            if (header.sourceModule === EARLY_CLOSURE_SOURCE_MODULE) {
                // ==================== LOAN EARLY CLOSURE (ES-556) ====================
                this.logger.log(`Processing LOAN EARLY CLOSURE voucher: ${voucherNo}`);
                if (!this.earlyClosureHold) throw new Error('Early closure service is not available');
                earlyClosureSummary = await this.earlyClosureHold.passInTransaction(queryRunner, voucherNo, header, details, postedBy);
            } else if (header.sourceModule === LOAN_REPAYMENT_SOURCE_MODULE) {
                // ==================== LOAN REPAYMENT (ES-558) ====================
                this.logger.log(`Processing LOAN REPAYMENT voucher: ${voucherNo}`);
                if (!this.repaymentHold) throw new Error('Loan repayment service is not available');
                repaymentSummary = await this.repaymentHold.passInTransaction(queryRunner, voucherNo, header, details, postedBy);
            } else if (isReagreement) {
                // ==================== LOAN RE-AGREEMENT ====================
                this.logger.log(`Processing LOAN RE-AGREEMENT voucher: ${voucherNo}`);
                reagreementSummary = await this.reagreementService!.passInTransaction(queryRunner, voucherNo, header, details, postedBy);
            } else if (isLoanVoucher) {
                // ==================== LOAN SPECIFIC LOGIC ====================
                this.logger.log(`Processing LOAN voucher for case: ${loanCaseNo}`);
                const lpQuery = `SELECT * FROM loan_pending WHERE loancaseno::text = $1`;
                const lpResult = await queryRunner.query(lpQuery, [loanCaseNo]);
                if (lpResult.length === 0) throw new Error(`Loan case ${loanCaseNo} not found in loan_pending`);
                const loan = lpResult[0];

                // ES-800: re-check the borrower and sureties at payout, then make an inactive borrower active (logged)
                await assertCaseMembersUsable(queryRunner, String(loanCaseNo));
                await activateBorrowerIfInactive(queryRunner, loan.mbno, String(loanCaseNo), postedBy);

                let rate = 12, penalrate = 2;
                try {
                    const rateKey = (loan.loantype === 'R' || loan.loantype === 'REG') ? 'RULE_LOAN_LT_INTEREST_RATE' : 'RULE_LOAN_EL_INTEREST_RATE';
                    rate = await this.systemConfigService.getConfigValue(rateKey);
                } catch (e) {
                    this.logger.warn(`Could not fetch interest rate for ${loan.loantype}, using default ${rate}%: ${(e as Error)?.message}`);
                }

                // The interest rate comes from the loan type's own card on "Modify Business
                // Rules" (busrules.rlnrate / alnrate / elnrate), the same screen that already
                // supplies its penal rate, grace days and same-month fee below. It used to be
                // a hidden system_configs value shared by every non-regular type, so editing a
                // card changed nothing. The card value is frozen onto the loan here, as before.
                // If a card is empty/zero, or the type is a legacy code, the old rate above is
                // kept, except Loan Against RD, whose own default is 9%.
                const rateColumnByType: Record<string, string> = { RLN: 'rlnrate', ALN: 'alnrate', ELN: 'elnrate' };
                const rateColumn = rateColumnByType[(loan.loantype || '').toUpperCase()];
                if (rateColumn) {
                    if (rateColumn === 'elnrate') rate = 9;
                    try {
                        const rateRows = await queryRunner.query(`SELECT ${rateColumn} AS card_rate FROM busrules ORDER BY appdate DESC LIMIT 1`);
                        const cardRate = parseFloat(rateRows[0]?.card_rate);
                        if (!isNaN(cardRate) && cardRate > 0) rate = cardRate;
                    } catch (e) {
                        this.logger.warn(`Could not read the ${loan.loantype} rate from Business Rules, keeping ${rate}%: ${(e as Error)?.message}`);
                    }
                }

                // Penal rate, grace days, and same-month penal %/divisor — all
                // configured PER LOAN TYPE on the "Modify Business Rules" screen
                // (busrules.{type}penalrate/{type}gracedays/{type}smpct/{type}smdiv).
                // Previously penalrate was hardcoded to 2 for every loan type, and
                // gracedays/smpenalpct/smpenaldiv were never read at all — every
                // real loan got gracedays=0 (grace period silently non-functional,
                // even a payment made exactly on the due date was charged a
                // penalty) regardless of what was configured. Lives in a separate
                // config table (busrules) from systemConfigService's own store,
                // hence the direct query here rather than going through that
                // service. Column names are built from a whitelist, never from
                // unvalidated input, before being interpolated into SQL.
                let gracedays = 0, smpenalpct = 1, smpenaldiv = 4;
                try {
                    const KNOWN_PREFIXES = ['rln', 'eln', 'aln', 'edl', 'fln'];
                    const upperType = (loan.loantype || '').toUpperCase();
                    let prefix = upperType.toLowerCase();
                    if (!KNOWN_PREFIXES.includes(prefix)) {
                        // Same classification used elsewhere for "which bucket does
                        // this loan type belong to" — falls back to 'rln' (regular)
                        // for anything unrecognized, matching the loan_master
                        // default when nothing better is known.
                        prefix = (['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes(upperType) || upperType.includes('EMERGENCY'))
                            ? 'aln' : 'rln';
                    }
                    const busRulesRows = await queryRunner.query(
                        `SELECT ${prefix}penalrate, ${prefix}gracedays, ${prefix}smpct, ${prefix}smdiv
                         FROM busrules ORDER BY appdate DESC LIMIT 1`
                    );
                    const row = busRulesRows[0] || {};
                    const configuredPenalRate = parseFloat(row[`${prefix}penalrate`]);
                    if (!isNaN(configuredPenalRate) && configuredPenalRate > 0) penalrate = configuredPenalRate;
                    const configuredGraceDays = parseInt(row[`${prefix}gracedays`], 10);
                    if (!isNaN(configuredGraceDays) && configuredGraceDays >= 0) gracedays = configuredGraceDays;
                    const configuredSmPct = parseFloat(row[`${prefix}smpct`]);
                    if (!isNaN(configuredSmPct) && configuredSmPct >= 0) smpenalpct = configuredSmPct;
                    const configuredSmDiv = parseFloat(row[`${prefix}smdiv`]);
                    if (!isNaN(configuredSmDiv) && configuredSmDiv > 0) smpenaldiv = configuredSmDiv;
                } catch (e) {
                    this.logger.warn(`Could not fetch penal/grace rules from busrules for ${loan.loantype}, using defaults (grace ${gracedays} days): ${(e as Error)?.message}`);
                }

                // ES-506: a rate the sanctioning officer set for THIS customer at sanction (loan_pending.rate / penalrate,
                // with a reason) wins over Business Rules. NULL = no exception, Business Rules apply as above.
                const lpRate = parseFloat(loan.rate);
                if (!isNaN(lpRate) && lpRate > 0) rate = lpRate;
                const lpPenal = loan.penalrate === null || loan.penalrate === undefined ? NaN : parseFloat(loan.penalrate);
                if (!isNaN(lpPenal) && lpPenal >= 0) penalrate = lpPenal;

                const sanctionedAmt = parseMoney(loan.sanctioned_amt);
                const noOfInstal = loan.no_of_instal || 1;
                // Reducing balance is the only supported interest method.
                // Principal and interest are always posted separately; there
                // is no combined-installment calculation branch anymore.
                const isEmergencyLoan = (['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes((loan.loantype || '').toUpperCase())
                    || (loan.loantype || '').toUpperCase().includes('EMERGENCY'));
                const balanceCol = isEmergencyLoan ? 'emergency_loan_balance' : 'regularloan';

                // Loan consolidation: the legacy system merged every new loan a
                // member took (of the same loan type) into whatever they already
                // owed, recalculating one combined monthly EMI each time — a
                // member never carried two separate payments for the same loan
                // type. Our own disbursement flow had no equivalent (confirmed by
                // searching this whole module and loan-eligibility.service.ts for
                // any "does this member already have an active loan of this type"
                // check — none existed), so a second loan became a fully
                // independent case with its own EMI. FOR UPDATE locks any existing
                // active case(s) of this type for this member for the rest of this
                // transaction, so two simultaneous disbursements can never both
                // consolidate against the same now-stale balance.
                // ES-851: one disbursement of a member at a time. The row lock below only locks loans that already exist, so two
                // vouchers of one member passed together (or two first loans) never saw each other's new loan and stayed separate.
                // The per-member lock is taken BEFORE the existing loans are read, so the second pass waits, then finds and
                // consolidates the loan the first one just created.
                await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`loan_disbursement_${loan.mbno}`]);
                const existingActiveLoans = await queryRunner.query(
                    `SELECT loancaseno, balance, loan_amt, no_of_instal, instal_amt, intt_amount FROM loan_master
                     WHERE mbno = $1 AND loantype = $2 AND balance > 0
                       AND loancaseno::text <> $3  -- ES-687: the case being disbursed is not one of its own old loans
                     FOR UPDATE`,
                    [loan.mbno, loan.loantype, String(loan.loancaseno)]
                );
                // ES-1028: an old loan that still has a pending NR Repayment voucher cannot be absorbed (that voucher would become
                // unpassable); the user must pass or reject it first.
                if (existingActiveLoans.length > 0) {
                    const pendingRepay = await queryRunner.query(
                        `SELECT voucher_no, loancaseno::text AS loancaseno FROM loan_repayment_holds
                          WHERE mbno::text = $1 AND status = 'PENDING' AND loancaseno::text = ANY($2::text[])`,
                        [String(loan.mbno), existingActiveLoans.map((r: any) => String(r.loancaseno))],
                    ).catch(() => []);
                    if (pendingRepay.length > 0) {
                        throw new BadRequestException(
                            `Loan consolidation blocked: old loan ${pendingRepay[0].loancaseno} has a pending repayment voucher (${pendingRepay[0].voucher_no}). ` +
                            `Pass or reject it first, then pass this loan.`);
                    }
                    // ES-852: the same for an old loan that has a pending early-closure voucher or an open re-agreement; absorbing it
                    // would make those vouchers unpassable (they say "loan is no longer active")
                    const oldCases = existingActiveLoans.map((r: any) => String(r.loancaseno));
                    const pendingClosure = await queryRunner.query(
                        `SELECT voucher_no, loancaseno::text AS loancaseno FROM loan_early_closure_holds
                          WHERE mbno::text = $1 AND status = 'PENDING' AND loancaseno::text = ANY($2::text[])`,
                        [String(loan.mbno), oldCases],
                    ).catch(() => []);
                    if (pendingClosure.length > 0) {
                        throw new BadRequestException(
                            `Loan consolidation blocked: old loan ${pendingClosure[0].loancaseno} has a pending early-closure voucher (${pendingClosure[0].voucher_no}). ` +
                            `Pass or reject it first, then pass this loan.`);
                    }
                    const openReagreement = await queryRunner.query(
                        `SELECT reagreement_no, old_loancaseno::text AS loancaseno FROM loan_reagreements
                          WHERE mbno::text = $1 AND status IN ('APPLIED', 'SANCTIONED', 'VOUCHERED') AND old_loancaseno::text = ANY($2::text[])`,
                        [String(loan.mbno), oldCases],
                    ).catch(() => []);
                    if (openReagreement.length > 0) {
                        throw new BadRequestException(
                            `Loan consolidation blocked: old loan ${openReagreement[0].loancaseno} has an open re-agreement (${openReagreement[0].reagreement_no}). ` +
                            `Pass or cancel it first, then pass this loan.`);
                    }
                }
                const existingBalanceTotal = existingActiveLoans.reduce(
                    (sum: number, r: any) => sum + (parseFloat(r.balance) || 0), 0
                );
                let combinedPrincipal = round2(existingBalanceTotal + sanctionedAmt);
                if (existingActiveLoans.length > 0) {
                    this.logger.log(`Consolidating ${existingActiveLoans.length} existing active ${loan.loantype} case(s) `
                        + `(total balance ₹${existingBalanceTotal}) into new case ${loan.loancaseno} — combined principal ₹${combinedPrincipal}`);

                    // DEFENSIVE RECONCILIATION — loan_master.balance (existingBalanceTotal
                    // above) and member_balances.{regularloan|emergency_loan_balance} are two
                    // independently-maintained figures for the same "member's outstanding on
                    // this loan type" concept. loan-application.service.ts's own eligibility
                    // check explicitly distrusts loan_master.balance ("set once at
                    // disbursement and never reduced") and reads member_balances instead;
                    // portfolio-wide as of 2026-09-21 the two totals disagreed by roughly 9x
                    // (₹697.9M in loan_master.balance vs ₹76.5M in member_balances) — not a
                    // rounding artifact, a real structural drift. Consolidating on whichever
                    // figure happens to be wrong would silently mis-size the new combined
                    // principal, so refuse rather than guess when they disagree materially for
                    // THIS member. This does not touch either value — it only blocks this one
                    // disbursement until the member's figures are reconciled by hand.
                    const mbRows = await queryRunner.query(
                        `SELECT COALESCE(${balanceCol}::numeric, 0) as v FROM member_balances WHERE mbno = $1`,
                        [loan.mbno]
                    );
                    const memberBalancesOutstanding = parseFloat(mbRows[0]?.v || '0');
                    const reconTolerance = 10; // whole-rupee rounding drift only
                    const reconDiff = Math.abs(existingBalanceTotal - memberBalancesOutstanding);
                    if (reconDiff > reconTolerance) {
                        throw new Error(
                            `Loan consolidation blocked for member ${loan.mbno} (${loan.loantype}): `
                            + `loan_master.balance total is ₹${existingBalanceTotal.toFixed(2)} but `
                            + `member_balances.${balanceCol} is ₹${memberBalancesOutstanding.toFixed(2)} `
                            + `(disagree by ₹${reconDiff.toFixed(2)}, tolerance ₹${reconTolerance}). `
                            + `These two balances must be reconciled manually before this member's `
                            + `loans can be consolidated — proceeding could over- or under-size the `
                            + `new combined principal.`
                        );
                    }
                }

                // oldClosureInterest — the NR/AP/penalty interest genuinely owed
                // on each old case being absorbed, as of the moment of
                // consolidation. Reuses calculateEarlyClosure() (a pure,
                // read-only quote — the same formula the standalone Early
                // Closure screen uses) instead of reimplementing the AP-average
                // method here. Deliberately takes only nrInterest + apInterest +
                // penalInterest, never finalClosureAmount or outstandingPrincipal
                // — outstandingPrincipal is already inside existingBalanceTotal/
                // combinedPrincipal above, so folding it in again here would
                // double-count the old principal. applyRdShare is false because
                // RD/Share sizing for THIS disbursement is computed fresh below
                // against the new combined principal, not the old case's own
                // closure-time RD/Share adjustment.
                let oldClosureInterestTotal = 0;
                // Principal the member already paid through payroll-lag credits on an old
                // case. loan_master.balance never drops for those (they are excluded from
                // the successor schedule) but the money is real, so it must not be folded
                // into the combined principal a second time.
                const lagNettingByCase: Record<string, number> = {};
                let totalLagNetting = 0;
                const oldClosureBreakdown: Record<string, { nrInterest: number; apInterest: number; penalInterest: number; closureInterest: number }> = {};
                if (existingActiveLoans.length > 0) {
                    const consolidationPostingDate = loanPostDate; // ES-633: old loans are closed up to the voucher (working) date
                    for (const oldLoan of existingActiveLoans) {
                        const closureQuote = await this.loanRepaymentService.calculateEarlyClosure(
                            oldLoan.loancaseno, consolidationPostingDate, 0, false, loan.mbno,
                        );

                        // Same defensive principle as the loan_master.balance vs
                        // member_balances check above, applied to a THIRD
                        // independent source: calculateEarlyClosure derives
                        // outstandingPrincipal from loan_repayment_ledger history,
                        // not from loan_master.balance. If they disagree for this
                        // specific old case, combinedPrincipal above was already
                        // sized off a balance this closure math doesn't agree
                        // with — refuse rather than price NR/AP interest against
                        // an installment-count split that doesn't match the money
                        // actually being folded in.
                        const oldBalanceForRecon = round2(parseFloat(oldLoan.balance) || 0);
                        const ledgerDerivedOutstanding = round2(closureQuote.outstandingPrincipal || 0);
                        // A payroll-lag credit explains the whole gap: balance minus the lag
                        // principal must equal the ledger-derived outstanding.
                        const lagOffset = round2(closureQuote.payrollLagPrincipalOffset || 0);
                        const lagExplained = lagOffset > 0
                            && Math.abs(oldBalanceForRecon - lagOffset - ledgerDerivedOutstanding) <= 10;
                        const ledgerReconDiff = lagExplained
                            ? 0
                            : Math.abs(oldBalanceForRecon - ledgerDerivedOutstanding);
                        if (lagExplained) {
                            lagNettingByCase[oldLoan.loancaseno] = lagOffset;
                            totalLagNetting = round2(totalLagNetting + lagOffset);
                        }
                        if (ledgerReconDiff > 10) {
                            throw new Error(
                                `Loan consolidation blocked for member ${loan.mbno}, old case ${oldLoan.loancaseno}: `
                                + `loan_master.balance is ₹${oldBalanceForRecon.toFixed(2)} but the closure-quote's `
                                + `ledger-derived outstanding principal is ₹${ledgerDerivedOutstanding.toFixed(2)} `
                                + `(disagree by ₹${ledgerReconDiff.toFixed(2)}, tolerance ₹10). This case's balance `
                                + `and its repayment history disagree and must be reconciled manually before it `
                                + `can be consolidated.`
                            );
                        }

                        const nrInterest = round2(closureQuote.nrInterest || 0);
                        const apInterest = round2(closureQuote.apInterest || 0);
                        const penalInterest = round2(closureQuote.penalInterest || 0);
                        const closureInterest = round2(nrInterest + apInterest + penalInterest);
                        oldClosureBreakdown[oldLoan.loancaseno] = { nrInterest, apInterest, penalInterest, closureInterest };
                        oldClosureInterestTotal = round2(oldClosureInterestTotal + closureInterest);
                        this.logger.log(`Old case ${oldLoan.loancaseno} closure interest as of consolidation: `
                            + `NR=₹${nrInterest} + AP=₹${apInterest} + penal=₹${penalInterest} = ₹${closureInterest}`);
                    }
                    if (totalLagNetting > 0) {
                        combinedPrincipal = round2(combinedPrincipal - totalLagNetting);
                        this.logger.log(`Payroll-lag principal already collected on absorbed case(s): ₹${totalLagNetting} — combined principal netted to ₹${combinedPrincipal}`);
                    }
                    if (oldClosureInterestTotal > 0) {
                        this.logger.log(`Total oldClosureInterest across ${existingActiveLoans.length} absorbed case(s): ₹${oldClosureInterestTotal} — will be withheld from fresh disbursement`);
                    }
                    consolidationSummary = {
                        newLoanCaseNo: loan.loancaseno,
                        memberNo: String(loan.mbno),
                        loanType: String(loan.loantype),
                        sanctionedAmount: sanctionedAmt,
                        existingOutstandingPrincipal: round2(existingBalanceTotal - totalLagNetting),
                        combinedPrincipal,
                        oldClosureInterestTotal,
                        disbursementDeductions: [],
                        shareRdDeductionTotal: 0,
                        totalWithheld: 0,
                        netDisbursement: sanctionedAmt,
                        repaymentPlan: {
                            installments: 0,
                            monthlyPrincipal: 0,
                            monthlyInterest: 0,
                            monthlyInstallment: 0,
                            slot: 0,
                            subSlot: null,
                            interestDelayMonths: 0,
                            firstDueDelayMonths: 0,
                            delayMonths: 0,
                        },
                        consolidatedCases: existingActiveLoans.map((oldLoan: any) => ({
                            loancaseno: oldLoan.loancaseno,
                            oldBalance: round2((parseFloat(oldLoan.balance) || 0) - (lagNettingByCase[oldLoan.loancaseno] || 0)),
                            ...oldClosureBreakdown[oldLoan.loancaseno],
                        })),
                    };
                }

                // Cooperative society's own interest rule (not standard bank
                // EMI amortization): equal-principal reducing-balance schedule
                // sized over the original term, plus 1 or 2 extra months of
                // interest on the full principal depending on which
                // application-date slot the member applied in (departmental/
                // salary-deduction processing delay). See loan-rb-schedule.util.ts
                // for the full method and rationale. Uses combinedPrincipal (not
                // just sanctionedAmt) so a consolidated loan's EMI genuinely
                // reflects the member's full combined debt, not just the new slice.
                // Slot delay months (RULE_LOAN_SLOT1_DELAY_MONTHS / _SLOT2_) —
                // configurable on "Modify Business Rules" (General Settings tab),
                // defaulting to the society's original 1/2 months. Read once here
                // and frozen onto loan_master.delay_months below, same as
                // penalrate/gracedays above, so a later change to the business
                // rule never silently reschedules an already-disbursed loan.
                let slot1DelayMonths = 1, slot2DelayMonths = 2;
                try {
                    slot1DelayMonths = await this.systemConfigService.getConfigValue('RULE_LOAN_SLOT1_DELAY_MONTHS');
                } catch (e) { this.logger.warn('Could not read RULE_LOAN_SLOT1_DELAY_MONTHS, using the built-in default: ' + (e as Error)?.message); }
                try {
                    slot2DelayMonths = await this.systemConfigService.getConfigValue('RULE_LOAN_SLOT2_DELAY_MONTHS');
                } catch (e) { this.logger.warn('Could not read RULE_LOAN_SLOT2_DELAY_MONTHS, using the built-in default: ' + (e as Error)?.message); }

                // Which application days fall in Slot 1 (RULE_LOAN_SLOT1_START_DAY /
                // _END_DAY) — Slot 2 is every other day by definition, so the two
                // slots can never be configured to overlap or leave a gap. Read
                // here for the same reason as the delay months above: resolved at
                // disbursement and frozen onto the loan, never re-read later.
                let slot1StartDay = DEFAULT_SLOT1_START_DAY, slot1EndDay = DEFAULT_SLOT1_END_DAY;
                try {
                    slot1StartDay = await this.systemConfigService.getConfigValue('RULE_LOAN_SLOT1_START_DAY');
                } catch (e) { this.logger.warn('Could not read RULE_LOAN_SLOT1_START_DAY, using the built-in default: ' + (e as Error)?.message); }
                try {
                    slot1EndDay = await this.systemConfigService.getConfigValue('RULE_LOAN_SLOT1_END_DAY');
                } catch (e) { this.logger.warn('Could not read RULE_LOAN_SLOT1_END_DAY, using the built-in default: ' + (e as Error)?.message); }

                // Constant-monthly-interest rounding (RULE_LOAN_ROUNDING_MODE).
                // Defaults to NEAREST — the society's manual/legacy worksheets work in
                // whole rupees, and this is the ONLY place the rounding is applied:
                // instal_amt below freezes it, and every later calculation
                // (getInstallmentStatus, calculateEarlyClosure) re-derives from
                // instal_amt rather than rounding again.
                let roundingMode: LoanRoundingMode = 'NEAREST';
                try {
                    const configured = await this.systemConfigService.getConfigValue('RULE_LOAN_ROUNDING_MODE');
                    if (['NONE', 'NEAREST', 'UP', 'DOWN'].includes(configured)) roundingMode = configured;
                } catch (e) { this.logger.warn('Could not read RULE_LOAN_ROUNDING_MODE, using NEAREST: ' + (e as Error)?.message); }

                // ES-458: with no application date, the voucher (working) date is used, never the PC / server clock
                const appDate = loan.app_date ? new Date(loan.app_date) : loanPostDate;
                const emiCalc = calculateConstantEmi(combinedPrincipal, rate, noOfInstal, appDate, slot1DelayMonths, slot2DelayMonths, roundingMode, slot1StartDay, slot1EndDay);
                const instalAmt = round2(emiCalc.monthlyPrincipal);
                // ES-633: the loan starts on the voucher (working) date, not on the clock of the moment it is passed
                const disbursedAt = loanPostDate;
                const firstDueMonth = firstDueMonthFromDisbursement(disbursedAt, emiCalc.firstDueDelayMonths);
                this.logger.log(`${LOAN_INTEREST_METHOD} slot ${emiCalc.slot}/${emiCalc.subSlot ?? 'STANDARD'} ` +
                    `(interest +${emiCalc.interestDelayMonths}mo, first EMI +${emiCalc.firstDueDelayMonths}mo, ` +
                    `slot1 window ${slot1StartDay}-${slot1EndDay}) — RB interest=${emiCalc.totalRBInterest}, delay interest=${emiCalc.delayInterest}, ` +
                    `separate interest schedule=${emiCalc.totalRBInterest} (rounding=${roundingMode}), principal EMI=${instalAmt}`);

                // Activate Loan
                const insertLoanMasterQuery = `
                    INSERT INTO loan_master (
                        mbno, loantype, loancaseno, loan_amt, payment_date,
                        rate, no_of_instal, instal_amt, balance, openbalance,
                        purpose, intt_amount, penalrate, gracedays, smpenalpct, smpenaldiv, delay_months, loan_payment_model, loan_interest_method
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
                    -- ES-687: the legacy creates the loan_master row when the loan is SANCTIONED, so a migrated
                    -- sanctioned-but-unpaid case already has one. That untouched row (nothing repaid yet) is
                    -- completed here; a row that has been paid on is never overwritten.
                    ON CONFLICT (loancaseno, mbno, loantype) DO UPDATE SET
                        loan_amt = EXCLUDED.loan_amt, payment_date = EXCLUDED.payment_date, rate = EXCLUDED.rate,
                        no_of_instal = EXCLUDED.no_of_instal, instal_amt = EXCLUDED.instal_amt, balance = EXCLUDED.balance,
                        openbalance = EXCLUDED.openbalance, purpose = EXCLUDED.purpose, intt_amount = EXCLUDED.intt_amount,
                        penalrate = EXCLUDED.penalrate, gracedays = EXCLUDED.gracedays, smpenalpct = EXCLUDED.smpenalpct,
                        smpenaldiv = EXCLUDED.smpenaldiv, delay_months = EXCLUDED.delay_months,
                        loan_payment_model = EXCLUDED.loan_payment_model, loan_interest_method = EXCLUDED.loan_interest_method
                    WHERE loan_master.balance = loan_master.loan_amt AND COALESCE(loan_master.openbalance, 0) = 0
                    RETURNING mbno
                `;
                this.logger.log(`Activating loan in loan_master for mbno: ${loan.mbno}`);
                const activated = await queryRunner.query(insertLoanMasterQuery, [
                    loan.mbno, loan.loantype, loan.loancaseno, combinedPrincipal, disbursedAt,
                    rate, noOfInstal, instalAmt, combinedPrincipal, 0,  // balance=combinedPrincipal, openbalance=0 (matches legacy)
                    loan.purpose || '', emiCalc.monthlyInterestForEMI, penalrate, gracedays, smpenalpct, smpenaldiv, emiCalc.firstDueDelayMonths,
                    'SEPARATE_INTEREST',
                    LOAN_INTEREST_METHOD,
                ]);
                const activatedRows = Array.isArray(activated?.[0]) ? activated[0] : activated;
                if (!activatedRows || activatedRows.length === 0) {
                    throw new BadRequestException(
                        `Loan case ${loan.loancaseno} of member ${loan.mbno} already has repayments or a changed balance, so it cannot be disbursed again.`);
                }

                // A penal rate the sanctioning officer set for THIS loan (with a reason) is kept as its own exception,
                // so the penalty engine charges it. Without a reason the stored penalrate is just the snapshot and
                // Business Rules keep applying.
                if (!isNaN(lpPenal) && lpPenal >= 0 && String(loan.rate_override_reason ?? '').trim() !== '') {
                    // ES-1001: the column is made sure of at server start (onModuleInit); an ALTER TABLE here locked every loan
                    // ES-1001: by member + case + type (case numbers are shared by several members), never by case number alone
                    await queryRunner.query(
                        `UPDATE loan_master SET penal_override = $1 WHERE mbno = $3 AND loancaseno::text = $2 AND loantype = $4`,
                        [lpPenal, String(loan.loancaseno), loan.mbno, loan.loantype]);
                }

                // Freeze this agreement's balance basis and principal EMI.
                // A later consolidation creates another immutable version;
                // it never rewrites the earlier schedule or ledger.
                await queryRunner.query(
                    `INSERT INTO loan_schedule_versions
                        (mbno, loantype, loancaseno, version_no, source, effective_date, first_due_month,
                         opening_principal, monthly_principal, installment_count, monthly_installment,
                         annual_rate, delay_months, source_case_no)
                     VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
                    [loan.mbno, loan.loantype, loan.loancaseno,
                        existingActiveLoans.length ? 'CONSOLIDATION' : 'ORIGINATION',
                        disbursedAt, firstDueMonth, combinedPrincipal,
                        round2(emiCalc.monthlyPrincipal), noOfInstal,
                        round2(emiCalc.monthlyPrincipal + emiCalc.monthlyInterestForEMI),
                        rate, emiCalc.firstDueDelayMonths, existingActiveLoans[0]?.loancaseno ?? null],
                );

                // Freeze the payroll-lag detection window for this consolidation —
                // see AddPayrollLagCredit1758900000000's doc comment. Only set when
                // an existing loan is actually being absorbed; a fresh loan (no
                // consolidation) has nothing to watch for. oldMonthlyPrincipal/
                // Interest is each absorbed loan's OWN frozen EMI split (its own
                // instal_amt minus its own loan_amt/no_of_instal) — summed across
                // every case being consolidated, the same way payroll would have
                // been deducting one line per active loan. The watch follows the
                // first scheduled EMI boundary, not the interest delay. The
                // new loan's own EMI) rather than a separate config value, per the
                // user's explicit instruction — BSP's real processing lag has
                // consistently landed well inside even the shorter 1-month slot in
                // every real case checked this session.
                if (existingActiveLoans.length > 0) {
                    let oldMonthlyPrincipal = 0;
                    let oldMonthlyInterest = 0;
                    for (const oldLoan of existingActiveLoans) {
                        const oldN = parseInt(oldLoan.no_of_instal, 10) || 0;
                        const oldAmt = parseFloat(oldLoan.loan_amt) || 0;
                        const oldInstal = parseFloat(oldLoan.instal_amt) || 0;
                        if (oldN <= 0) continue;
                        const mp = round2(oldAmt / oldN);
                        oldMonthlyPrincipal += mp;
                        // Separate-interest loans keep instal_amt principal-only, so the old
                        // EMI's interest is the constant monthly interest stored in intt_amount
                        // (what payroll actually deducts alongside the principal). Older loans
                        // whose instal_amt still embeds interest keep the original split.
                        const oldConstantInterest = parseFloat(oldLoan.intt_amount) || 0;
                        oldMonthlyInterest += oldConstantInterest > 0
                            ? round2(oldConstantInterest)
                            : round2(Math.max(0, oldInstal - mp));
                    }
                    const watchUntil = new Date(loanPostDate);
                    watchUntil.setMonth(watchUntil.getMonth() + emiCalc.firstDueDelayMonths);
                    // loancaseno alone is unscoped enough to hit a different member's
                    // case sharing this number, or (within this same member) the
                    // sibling case of another loan type — same class of collision
                    // found and fixed in loan-repayment.service.ts this session.
                    await queryRunner.query(
                        `UPDATE loan_master
                         SET payroll_lag_watch_until = $1, payroll_lag_old_principal = $2, payroll_lag_old_interest = $3
                         WHERE loancaseno::text = $4 AND mbno = $5 AND loantype = $6`,
                        [watchUntil, round2(oldMonthlyPrincipal), round2(oldMonthlyInterest), loan.loancaseno, loan.mbno, loan.loantype]
                    );
                    this.logger.log(`Payroll-lag watch armed for case ${loan.loancaseno}: `
                        + `expecting up to one more old-rate payment of ~₹${round2(oldMonthlyPrincipal)}+₹${round2(oldMonthlyInterest)} `
                        + `through ${watchUntil.toDateString()}`);
                }

                // Persist the true reducing-balance schedule separately from
                // the flat instal_amt above — early closure reads this table
                // for genuine accrued interest, never the constant-EMI split.
                // Built from combinedPrincipal, so a consolidated loan finally
                // gets a real RB schedule (and therefore the proper
                // rbAdjustment reconciliation at early closure) — something no
                // migrated/legacy multi-loan account ever had, since this is the
                // only place in the codebase that ever writes loan_rb_schedule.
                await persistRbSchedule(queryRunner, loan.loancaseno, loan.mbno, loan.loantype, emiCalc.rbSchedule);

                // Close out every case just absorbed into this new one — balance
                // zeroed (not via the normal repayment path, since no money
                // actually moved) and a real ledger row explaining why, so the
                // old case's own history shows a genuine reason it reached zero
                // rather than silently disappearing. consolidated_into_loancaseno
                // keeps a permanent, queryable link from old case to new.
                for (const oldLoan of existingActiveLoans) {
                    const oldBalance = round2((parseFloat(oldLoan.balance) || 0) - (lagNettingByCase[oldLoan.loancaseno] || 0));
                    const breakdown = oldClosureBreakdown[oldLoan.loancaseno] || { nrInterest: 0, apInterest: 0, penalInterest: 0, closureInterest: 0 };
                    // mbno+loantype-scoped for the same reason as the arming UPDATE above —
                    // existingActiveLoans was fetched WHERE mbno=loan.mbno AND
                    // loantype=loan.loantype, so oldLoan is guaranteed to share both.
                    await queryRunner.query(
                        `UPDATE loan_master SET balance = 0, consolidated_into_loancaseno = $1 WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                        [loan.loancaseno, oldLoan.loancaseno, loan.mbno, loan.loantype]
                    );
                    // BUG FIX: this row used to post the old balance as BOTH
                    // payment_amount and principal_amount (the same bound
                    // parameter, $7, reused for both) with interest_amount
                    // hardcoded 0 — so oldClosureInterest was invisible in this
                    // old case's own audit trail even after being computed and
                    // withheld above. principal_amount is the transferred
                    // balance only (already inside combinedPrincipal, so it is
                    // NOT charged again here); interest_amount/penal_amount are
                    // the NR+AP / penalty components actually withheld from the
                    // member's fresh cash; payment_amount is the total value
                    // this consolidation event represents for this old case.
                    await queryRunner.query(
                        `INSERT INTO loan_repayment_ledger
                            (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                             principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, NULL, $11, $12)`,
                        [
                            loan.mbno, oldLoan.loancaseno, loan.loantype, loanPostDate,
                            loanPostDate.getMonth() + 1, loanPostDate.getFullYear(),
                            round2(oldBalance + breakdown.closureInterest), oldBalance,
                            round2(breakdown.nrInterest + breakdown.apInterest), breakdown.penalInterest,
                            `Consolidated into loan case ${loan.loancaseno} (principal ₹${oldBalance} `
                            + `+ closure interest ₹${breakdown.closureInterest}: NR ₹${breakdown.nrInterest} `
                            + `+ AP ₹${breakdown.apInterest} + penal ₹${breakdown.penalInterest})`,
                            postedBy,
                        ]
                    );
                }

                // Loan Against RD (ELN): lock the member's RD as security, inside
                // this same transaction, so a loan can never be disbursed without
                // its lock and a failed disbursement leaves no lock behind. Any
                // earlier ELN case absorbed above is closed here, so its lock is
                // released first and the single new lock covers the combined
                // principal. The 90% / ₹5 lakh rule is re-checked now (the RD may
                // have changed since the application) against the locks as they
                // stand inside this transaction.
                if ((loan.loantype || '').toUpperCase() === 'ELN') {
                    const rdLienService = this.rdLienService ?? new RdLienService(
                        this.dataSource, this.rdBalanceEventsService, new RdRulesService(this.dataSource),
                    );
                    for (const oldLoan of existingActiveLoans) {
                        await rdLienService.release(
                            String(oldLoan.loancaseno), postedBy, `CONSOLIDATED INTO ${loan.loancaseno}`, queryRunner,
                        );
                    }
                    const rdCheck = await this.loanEligibilityService.checkEligibility(
                        loan.mbno, combinedPrincipal, 'ELN', queryRunner,
                    );
                    if (!rdCheck.isEligible) {
                        throw new Error(`Loan Against RD cannot be disbursed: ${rdCheck.message}`);
                    }
                    await rdLienService.place(
                        { mbno: String(loan.mbno), loanCaseNo: String(loan.loancaseno), amount: combinedPrincipal, placedBy: postedBy },
                        queryRunner,
                    );
                    this.logger.log(`RD lien of ₹${combinedPrincipal} placed for Loan Against RD case ${loan.loancaseno}`);
                }

                // Mirror of the decrement in loan-repayment.service.ts
                // (recordLoanRepayment / executeEarlyClosure) — until now
                // nothing on the disbursement side ever increased
                // member_balances, so the eligibility check in
                // loan-application.service.ts (which reads member_balances as
                // "current outstanding") never reflected a newly disbursed
                // loan; only repayments/closures ever moved the number, and
                // only downward. UPDATE...RETURNING falls back to INSERT for
                // members with no row yet — member_balances has no unique
                // constraint on mbno to UPSERT against. isEmergencyLoan/balanceCol
                // declared once, up near sanctionedAmt above, and reused here.
                const balUpdateResult = await queryRunner.query(
                    `UPDATE member_balances SET ${balanceCol} = COALESCE(${balanceCol}, 0) + $1 WHERE mbno = $2 RETURNING mbno`,
                    [round2(sanctionedAmt - totalLagNetting), loan.mbno]
                );
                // TypeORM's postgres driver returns [rows, affectedCount] for UPDATE ... RETURNING,
                // so the bare result's .length is always 2 — read the rows array.
                const balUpdatedRows = Array.isArray(balUpdateResult[0]) ? balUpdateResult[0] : balUpdateResult;
                if (balUpdatedRows.length === 0) {
                    const openingLoanBalance = round2(sanctionedAmt - totalLagNetting);
                    await queryRunner.query(
                        `INSERT INTO member_balances (mbno, emergency_loan_balance, regularloan) VALUES ($1, $2, $3)`,
                        [loan.mbno, isEmergencyLoan ? openingLoanBalance : 0, isEmergencyLoan ? 0 : openingLoanBalance]
                    );
                }

                // RD & Share Value requirement — per loan type, configurable and
                // defaulting to on (see loan-eligibility.service.ts). Any shortfall
                // is withheld from what's actually handed to the member, never
                // added on top of the sanctioned amount they owe: loan_master
                // above was already created for the FULL combinedPrincipal, but
                // the cash/transfer leg posted below is reduced by the shortfall,
                // and that same amount is separately credited to the RD/Share GL
                // heads instead of the member's hand.
                //
                // CORRECTED (was briefly "fixed" to pass combinedPrincipal here,
                // which was itself wrong — caught by the worked-example
                // verification script, see _verify-worked-example-500k.ts):
                // checkEligibility()/getDisbursementDeductions() ALREADY adds the
                // member's existing outstanding internally
                // (getExistingOutstanding() reads the exact same
                // member_balances.{regularloan|emergency_loan_balance} column
                // existingBalanceTotal was reconciled against above) — its
                // `totalExposure = existingOutstanding + loanAmount`. Passing
                // combinedPrincipal (which is ALSO existingOutstanding +
                // sanctionedAmt) double-counts the old balance: totalExposure
                // would become 2×existingOutstanding + sanctionedAmt instead of
                // existingOutstanding + sanctionedAmt. The function's contract is
                // "pass the fresh/incremental amount"; it reconstructs total
                // exposure (= combinedPrincipal) itself. sanctionedAmt is correct
                // here, unconditionally — this is a no-op change from the
                // original code, restored after being briefly (and wrongly)
                // "fixed".
                const deductions = await this.loanEligibilityService.getDisbursementDeductions(
                    loan.mbno, sanctionedAmt, loan.loantype,
                );
                // ES-98: a negative RD (left by the yearly group insurance) is cleared first, but only as far as
                // the fresh cash left after the old-case closure interest and the RD/Share shortfall can cover —
                // the payout is never driven negative. Whatever is not covered stays negative until next time.
                for (const d of deductions) {
                    if (d.kind !== 'RD_NEGATIVE') continue;
                    const otherWithheld = deductions.filter(x => x.kind !== 'RD_NEGATIVE').reduce((sum, x) => sum + x.amount, 0);
                    const room = Math.max(0, round2(sanctionedAmt - oldClosureInterestTotal - otherWithheld));
                    d.amount = round2(Math.min(d.amount, room));
                }
                const shareRdDeductionTotal = round2(deductions.reduce((sum, d) => sum + d.amount, 0));

                // cashAfterOldInterest / netDisbursement guard — oldClosureInterest
                // plus any RD/Share shortfall are both withheld from the same pool
                // of fresh cash (sanctionedAmt). If that pool can't cover them,
                // proceeding would either produce a negative payout or silently
                // under-fund the RD/Share/interest postings below (the per-leg
                // Math.min cap prevents any single cash leg from going negative,
                // but leaves the shortfall unposted instead of erroring) — refuse
                // outright instead, per spec: no partial-payment feature, no
                // silent under-funding.
                const totalWithheld = round2(oldClosureInterestTotal + shareRdDeductionTotal);
                if (totalWithheld > sanctionedAmt) {
                    // ES-853: a business refusal, so it answers 400 (a plain Error was HTTP 500)
                    throw new BadRequestException(
                        `Loan consolidation blocked for member ${loan.mbno} (${loan.loantype}): total `
                        + `withholding (oldClosureInterest ₹${oldClosureInterestTotal} + RD/Share shortfall `
                        + `₹${shareRdDeductionTotal} = ₹${totalWithheld}) exceeds the fresh disbursement of `
                        + `₹${sanctionedAmt}. This would produce a negative payout, which this system does not `
                        + `support — the member must cover the shortfall directly, or the fresh loan amount `
                        + `must be increased, before this can be disbursed.`
                    );
                }

                if (consolidationSummary) {
                    consolidationSummary.disbursementDeductions = deductions.map((deduction) => ({
                        code: deduction.code,
                        name: deduction.name,
                        amount: round2(deduction.amount),
                        kind: deduction.kind,
                    }));
                    consolidationSummary.shareRdDeductionTotal = shareRdDeductionTotal;
                    consolidationSummary.totalWithheld = totalWithheld;
                    consolidationSummary.netDisbursement = round2(sanctionedAmt - totalWithheld);
                    consolidationSummary.repaymentPlan = {
                        installments: noOfInstal,
                        monthlyPrincipal: instalAmt,
                        monthlyInterest: round2(emiCalc.monthlyInterestForEMI),
                        monthlyInstallment: round2(instalAmt + emiCalc.monthlyInterestForEMI),
                        slot: emiCalc.slot,
                        subSlot: emiCalc.subSlot,
                        interestDelayMonths: emiCalc.interestDelayMonths,
                        firstDueDelayMonths: emiCalc.firstDueDelayMonths,
                        delayMonths: emiCalc.delayMonths,
                    };
                }

                let remainingDeduction = totalWithheld;
                if (remainingDeduction > 0) {
                    this.logger.log(`Total withheld from disbursement: ₹${remainingDeduction} `
                        + `(oldClosureInterest ₹${oldClosureInterestTotal} + RD/Share shortfall ₹${shareRdDeductionTotal})`);
                }

                // ES-757 / ES-758: the loan created here takes its principal from the sanction, so the voucher's loan lines must
                // add up to that same amount. A voucher with no loan line posted a loan with no ledger rows, and a sanction
                // changed after the voucher was staged made the loan differ from the money posted. Refuse both; nothing is written.
                {
                    const skipCodes = new Set(deductions.map((d: any) => String(d.code ?? '').trim()).filter(Boolean));
                    const loanLines = details.filter((d: any) => !skipCodes.has(String(d.code ?? '').trim())
                        && String(d.trans_type ?? '').toUpperCase() !== 'R');
                    if (loanLines.length === 0) {
                        throw new BadRequestException(`Voucher ${voucherNo} has no loan line, so nothing would be posted for case ${loan.loancaseno}. Reject (delete) it and create it again.`);
                    }
                    const loanLinesTotal = round2(loanLines.reduce((s: number, d: any) => s + parseMoney(d.trans_amt), 0));
                    if (Math.abs(loanLinesTotal - sanctionedAmt) > 0.005) {
                        throw new BadRequestException(
                            `Voucher ${voucherNo} pays ₹${loanLinesTotal} for loan case ${loan.loancaseno}, but the sanctioned amount is ₹${sanctionedAmt} `
                            + `(the sanction was probably changed after the voucher was made). Reject (delete) the voucher and create it again.`);
                    }
                }

                await takeLedgerIds(); // ES-497: all checks above passed; from here ledger rows are written
                let netPaidOut = 0; // ES-630: cash / bank actually handed over, credited to the cash or bank head below
                // Post Breakdown for Loan
                // ES-513: the staged voucher also carries the Receipt lines of the share / RD shortfall (the Loan Payment
                // screen shows them as deductions). Those amounts are posted ONCE, by the deductions loop below, to
                // their own heads. They used to be posted here as well: a second credit to the same heads, and a cash
                // payment of the same amount in the Cash Book (45,000 + 2,500 + 2,500 paid out for a 45,000 payout).
                const deductionHeadCodes = new Set(deductions.map((d: any) => String(d.code ?? '').trim()).filter(Boolean));
                for (const detail of details) {
                    if (deductionHeadCodes.has(String(detail.code ?? '').trim())) continue;
                    const fullAmt = parseMoney(detail.trans_amt);

                    // ES-686: a Receipt line the user added on the Loan Payment screen (an expense / fee head such as
                    // E1018 AGM EXP.) is money TAKEN from the loan amount, as in the legacy: the head is credited and
                    // the cash paid out is lower by the same amount. It used to be posted like a second loan leg
                    // (head debited, cash paid out higher). Lines staged before this fix carry 'P' and keep the old shape.
                    if (String(detail.trans_type ?? '').toUpperCase() === 'R') {
                        if (fullAmt <= 0) continue;
                        const receiptHead = String(detail.code ?? '').trim();
                        if (!receiptHead) {
                            throw new BadRequestException(`Voucher ${voucherNo} has a deduction line with no head code. Reject (delete) it and enter it again.`);
                        }
                        await queryRunner.query(`
                            INSERT INTO ledger (
                                trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                                trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                                narration, username, ledgerid
                            ) VALUES ($1, $2, 'CR', $3, $4, $5, 'OTH', $6, $7, 'JV', $8, 0, $9, $10, $11)
                        `, [
                            nextTransNo++, loanPostDate, receiptHead, loan.mbno, loan.loancaseno,
                            fullAmt, voucherNo, mode, detail.narration || '', postedBy, nextLedgerId++,
                        ]);
                        await queryRunner.query(`
                            INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no)
                            VALUES ($1, $2, $3, $4, 0, 0, $5, $6)
                        `, [receiptHead, detail.narration || 'Loan deduction', mode === 'C' ? fullAmt : 0, mode === 'C' ? 0 : fullAmt, loanPostDate, voucherNo]);
                        netPaidOut = round2(netPaidOut - fullAmt);
                        continue;
                    }
                    const withheld = Math.min(remainingDeduction, fullAmt);
                    remainingDeduction -= withheld;
                    const amt = fullAmt - withheld;
                    // ES-799: the loan principal is debited to the head of the LOAN TYPE (RLN = A1002, others A1047). A staged
                    // line naming any other head (an expense head, for example) is refused, never posted there.
                    const headCode = principalHeadForLoanType(loan.loantype);
                    const stagedHead = wrongLoanLineHead(detail.code, loan.loantype);
                    if (stagedHead) {
                        throw new BadRequestException(
                            `Voucher ${voucherNo}: the loan line is staged to head ${stagedHead}, but a ${loan.loantype} loan must be posted to ${headCode}. Reject (delete) the voucher and create it again.`);
                    }

                    if (fullAmt <= 0) continue;

                    // Ledger Insert
                    // BUG FIX 41: was hardcoded 'P' (a payment/receipt marker, not a
                    // real accounting direction) for every leg regardless of which
                    // head it was — corrupting any report that classifies Debit vs
                    // Credit off trans_type (General Ledger, Member Ledger Report,
                    // Detail/Bank Detail Ledger). Disbursing a loan always increases
                    // this debit-normal Asset head, so this always resolves to 'DR'.
                    const loanLegDirection = await this.increaseDirection(queryRunner, headCode);
                    this.logger.log(`Posting to ledger: ${headCode}, Amount: ${amt}, Type: ${loanLegDirection}`);
                    await queryRunner.query(`
                        INSERT INTO ledger (
                            trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                            trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                            narration, username, ledgerid
                        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                    `, [
                        nextTransNo++, loanPostDate, loanLegDirection, headCode, loan.mbno,
                        loan.loancaseno, loan.loantype,
                        fullAmt, voucherNo, 'JV', mode, 0,
                        detail.narration || '', postedBy, nextLedgerId++
                    ]);

                    // Cashbook Insert — cash actually handed over (net of withholdings);
                    // the ledger row above carries the full loan principal like the legacy J voucher.
                    if (amt <= 0) continue;
                    netPaidOut = round2(netPaidOut + amt);
                    let rcash = 0, rtransfer = 0, pcash = 0, ptransfer = 0;
                    if (mode === 'C') pcash = amt; else ptransfer = amt;

                    await queryRunner.query(`
                        INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    `, [headCode, detail.narration || 'Loan Disbursement', rcash, rtransfer, pcash, ptransfer, loanPostDate, voucherNo]);
                }

                // ES-630: the other side of the payment, as legacy does (A1047 DR / A1001 CR): the cash in hand (A1001), or the
                // bank head chosen on the voucher, is credited with what was actually paid out. Day Book and Cash Book read
                // the cash position from these A1001 lines, so without it the day's closing cash stayed too high.
                if (netPaidOut > 0) {
                    const bankHead = bankHeadFromRemarks || (header.bankName && /^[A-Za-z]\d{3,5}$/.test(String(header.bankName).trim()) ? String(header.bankName).trim() : null);
                    if (paidByBank && !bankHead) {
                        throw new BadRequestException(`Voucher ${voucherNo} is paid by bank but does not say which bank account. Reject (delete) it and create it again with the bank chosen.`);
                    }
                    if (paidByBank) await assertBankHead(queryRunner, bankHead); // ES-814: checked again at Pass
                    const cashHead = paidByBank ? bankHead! : 'A1001';
                    await queryRunner.query(`
                        INSERT INTO ledger (
                            trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                            trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                            narration, username, ledgerid
                        ) VALUES ($1, $2, 'CR', $3, $4, $5, $6, $7, $8, 'JV', $9, 0, $10, $11, $12)
                    `, [
                        nextTransNo++, loanPostDate, cashHead, loan.mbno, loan.loancaseno,
                        cashHead === 'A1001' ? 'CINH' : 'BANK', netPaidOut, voucherNo, mode,
                        `Loan disbursement paid ${mode === 'C' ? 'in cash' : 'by bank'} - case ${loan.loancaseno}`, postedBy, nextLedgerId++,
                    ]);
                }

                // Post the withheld RD/Share amounts to their own GL heads —
                // same ledger/cashbook shape as the disbursement lines above,
                // just crediting the member's RD/Share pool instead of handing
                // them cash.
                for (const deduction of deductions) {
                    if (deduction.amount <= 0) continue;
                    // Same BUG FIX 41 as the disbursement leg above — crediting the
                    // member's RD/Share pool increases a credit-normal Liability
                    // head, so this always resolves to 'CR'.
                    const deductionDirection = await this.increaseDirection(queryRunner, deduction.code);
                    this.logger.log(`Posting RD/Share deduction to ledger: ${deduction.code}, Amount: ${deduction.amount}, Type: ${deductionDirection}`);
                    await queryRunner.query(`
                        INSERT INTO ledger (
                            trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                            trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                            narration, username, ledgerid
                        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                    `, [
                        nextTransNo++, loanPostDate, deductionDirection, deduction.code, loan.mbno,
                        loan.loancaseno, deduction.kind === 'SHARE' ? 'SHR' : 'CD',
                        deduction.amount, voucherNo, 'JV', mode, 0,
                        deduction.name, postedBy, nextLedgerId++
                    ]);

                    await queryRunner.query(`
                        INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no)
                        VALUES ($1, $2, 0, 0, 0, 0, $3, $4)
                    `, [deduction.code, deduction.name, loanPostDate, voucherNo]);

                    // The RD balance timeline (rd_balance_events) must also
                    // reflect this addition — it's what the opening-balance
                    // interest calculator (Step 8) and the next loan's
                    // eligibility check (Step 9, above) both read as the
                    // member's current RD balance. Posted within THIS SAME
                    // transaction: if disbursement fails after this point and
                    // rolls back, the balance event rolls back with it (see
                    // appendEvent's externalQueryRunner handling).
                    if (deduction.kind === 'RD' && deduction.amount > 0) {
                        const yearcode = await this.getCurrentYearcode(queryRunner);
                        if (yearcode) {
                            await this.rdBalanceEventsService.recordLoanAddition(
                                loan.mbno, yearcode, deduction.amount, loanPostDate,
                                `RD shortfall withheld from loan ${loan.loancaseno} disbursement`,
                                postedBy, queryRunner,
                            );
                        } else {
                            this.logger.warn(`No current financial year found — RD balance event for loan ${loan.loancaseno}'s shortfall was NOT recorded`);
                        }

                        // ES-577: the shortfall is real RD/CD money now, so it also raises the member's one RD/CD balance
                        // (member_balances.compulsory_deposit, the figure eligibility, the lien and withdrawals read).
                        // The timeline event above is for interest only. The member_balances row exists at this point
                        // (created above with the loan balance); the INSERT is only a safeguard.
                        await this.creditRdShortfallToBalance(queryRunner, loan.mbno, deduction.amount);
                    }

                    // BUG FIX: the RD branch above kept the member's RD
                    // balance (rd_balance_events) in sync with what was just
                    // withheld, but Share had no equivalent — a withheld
                    // Share shortfall was posted to the Share GL head above
                    // but never credited to member_balances.shares, so the
                    // member's tracked Share balance (read by
                    // LoanEligibilityService.getShareBalance, the exact same
                    // column executeEarlyClosure debits on closure) stayed at
                    // its old value even after the member effectively paid
                    // into it. The member_balances row for loan.mbno is
                    // already guaranteed to exist by this point (the
                    // regularloan/emergency_loan_balance UPDATE-or-INSERT
                    // above runs first), so a plain UPDATE is sufficient here
                    // — no INSERT fallback needed.
                    if (deduction.kind === 'SHARE' && deduction.amount > 0) {
                        await queryRunner.query(
                            `UPDATE member_balances SET shares = COALESCE(shares, 0) + $1 WHERE mbno = $2`,
                            [deduction.amount, loan.mbno]
                        );
                    }

                    // ES-98: clearing the negative RD adds back to the real RD balance (the same column the group
                    // insurance run debited). It never touches rd_balance_events, which tracks a different pot.
                    if (deduction.kind === 'RD_NEGATIVE' && deduction.amount > 0) {
                        await queryRunner.query(
                            `UPDATE member_balances SET compulsory_deposit = COALESCE(compulsory_deposit, 0) + $1 WHERE mbno::numeric = $2::numeric`,
                            [deduction.amount, loan.mbno]
                        );
                    }
                }

                // Post oldClosureInterest to the interest-income head, once per
                // absorbed old case, so each is separately audit-linked (which
                // old case produced how much, and its NR/AP/penal split) rather
                // than folded into one unexplained reduction in what the member
                // receives. I1002 "INTT FROM MEMBER" is the same generic
                // loan-interest-income head the rest of the system posts loan
                // interest to (see loan-reports.service.ts).
                for (const oldLoan of existingActiveLoans) {
                    const breakdown = oldClosureBreakdown[oldLoan.loancaseno];
                    if (!breakdown || breakdown.closureInterest <= 0) continue;
                    // ES-46: per-loan-type child of I1002 (falls back to I1002 for other types)
                    const closureInterestHeadCode = interestHeadForLoanType(loan.loantype);
                    const closureInterestDirection = await this.increaseDirection(queryRunner, closureInterestHeadCode);
                    const closureNarration = `Old case ${oldLoan.loancaseno} closure interest on consolidation `
                        + `into ${loan.loancaseno} (NR ₹${breakdown.nrInterest} + AP ₹${breakdown.apInterest} `
                        + `+ penal ₹${breakdown.penalInterest})`;
                    this.logger.log(`Posting oldClosureInterest to ledger: ${closureInterestHeadCode}, `
                        + `Amount: ${breakdown.closureInterest}, Type: ${closureInterestDirection}`);
                    await queryRunner.query(`
                        INSERT INTO ledger (
                            trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                            trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                            narration, username, ledgerid
                        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                    `, [
                        nextTransNo++, loanPostDate, closureInterestDirection, closureInterestHeadCode, loan.mbno,
                        loan.loancaseno, 'OTH',
                        breakdown.closureInterest, voucherNo, 'JV', mode, 0,
                        closureNarration, postedBy, nextLedgerId++
                    ]);

                    await queryRunner.query(`
                        INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no)
                        VALUES ($1, $2, 0, 0, 0, 0, $3, $4)
                    `, [closureInterestHeadCode, `INTT FROM MEMBER ${loan.loantype} (old loan consolidation)`, loanPostDate, voucherNo]);
                }

                this.logger.log(`Marking loan as PAID in loan_pending for case: ${loanCaseNo}`);
                await queryRunner.query(`UPDATE loan_pending SET flg_paid = 'Y' WHERE loancaseno::text = $1`, [loanCaseNo]);

            } else {
                // ==================== GENERIC POSTING LOGIC ====================
                this.logger.log(`Processing GENERIC voucher: ${voucherNo}`);

                // JOURNAL vouchers (Journal Transfer) are created PENDING by JournalTransferService and
                // posted here. They differ from receipt/payment vouchers: every line carries its OWN
                // member/head (the voucher header's memberId is only the first member), vchr_type is 'JV',
                // and no physical cash moves, so they must not write the Cash Book. The staged acc_type
                // (RLN / ALN for loan heads) is copied onto the ledger row, and a member's balance column
                // is moved for the loan heads that have one (see getBalanceColumn / reverseTransaction).
                const isJournalVoucher = String(header.voucherType || '').toUpperCase() === 'JOURNAL';

                // ES-415: every line must name its head. A line without one used to be posted to 'GL000', a head
                // that does not exist, so the money disappeared from every real head's balance.
                const linesWithoutHead = details.filter((d: any) => !String(d.code ?? '').trim());
                if (linesWithoutHead.length > 0) {
                    throw new BadRequestException(
                        `Voucher ${voucherNo}: ${linesWithoutHead.length} line(s) have no head code (trans_no ${linesWithoutHead.map((d: any) => d.trans_no).join(', ')}). Fix or reject the voucher.`,
                    );
                }

                if (isJournalVoucher) {
                    // A journal is posted on ITS OWN date (the working date it was entered on), not on the day it happens to
                    // be passed, the same as receipts and payments. If that day has been closed by Day-End since, it is
                    // refused with a clear message (reject the voucher and enter it again on the open date).
                    let journalPostDate = fallbackDay;
                    if (header.voucherDate && !isNaN(new Date(header.voucherDate).getTime())) {
                        journalPostDate = new Date(header.voucherDate);
                        try {
                            await assertPostingDateOpen(queryRunner, journalPostDate);
                        } catch (e: any) {
                            throw new BadRequestException(
                                `Voucher ${voucherNo} is dated ${formatDateForDB(journalPostDate)} and that day is closed. Reject (delete) it and enter it again on an open date.`);
                        }
                    }
                    // ES-870: a Member Balance Transfer staged amounts from the balances of that day. Another voucher may have taken
                    // the money since, so the balance of the debit head is read again here, per member, and the pass is refused when it
                    // is no longer enough (it used to post the staged amount and take the head below zero).
                    if (header.sourceModule === MEMBER_BALANCE_TRANSFER_SOURCE_MODULE) {
                        const debitHeadCode = ((header.remarks || '').match(/MBT_DEBIT:([^|]+)/) || [])[1]?.trim();
                        if (debitHeadCode) {
                            const staged = new Map<string, number>();
                            for (const d of details) {
                                if (String(d.code).trim() === debitHeadCode && d.mbno && (d.trans_type === 'DR' || d.trans_type === 'D')) {
                                    staged.set(String(d.mbno), (staged.get(String(d.mbno)) || 0) + parseMoney(d.trans_amt));
                                }
                            }
                            if (staged.size > 0) {
                                const heldRows = await queryRunner.query(
                                    `SELECT mbno::text AS mbno,
                                            COALESCE(SUM(CASE WHEN trans_type = 'CR' THEN trans_amt::numeric ELSE 0 END), 0)
                                          - COALESCE(SUM(CASE WHEN trans_type = 'DR' THEN trans_amt::numeric ELSE 0 END), 0) AS bal
                                       FROM ledger WHERE code = $1 AND mbno::text = ANY($2) GROUP BY mbno`,
                                    [debitHeadCode, [...staged.keys()]],
                                );
                                const held = new Map<string, number>(heldRows.map((r: any) => [String(r.mbno), Number(r.bal) || 0]));
                                for (const [m, amt] of staged) {
                                    const have = held.get(m) ?? 0;
                                    if (amt > have + 0.005) {
                                        throw new BadRequestException(
                                            `Voucher ${voucherNo} cannot be passed: member ${m} now holds only ₹${have.toFixed(2)} on ${debitHeadCode} but the transfer takes ₹${amt.toFixed(2)}. The balance changed after the transfer was raised. Reject this voucher and generate the transfer again.`);
                                    }
                                }
                            }
                        }
                    }
                    // ES-1105: the lien and the minimum balance are checked again at Pass (a lien may have been placed since)
                    {
                        const rdDebits = new Map<string, number>();
                        for (const d of details) {
                            if (String(d.code).trim() === 'L1004' && d.mbno && (d.trans_type === 'DR' || d.trans_type === 'D')) {
                                rdDebits.set(String(d.mbno), (rdDebits.get(String(d.mbno)) || 0) + parseMoney(d.trans_amt));
                            }
                        }
                        await assertRdDebitsKeepLien(queryRunner, rdDebits);
                    }
                    await takeLedgerIds(); // ES-497
                    for (const detail of details) {
                        const amt = parseMoney(detail.trans_amt);
                        const headCode = detail.code; // checked above: never empty (ES-415)
                        const drcr = (detail.trans_type === 'CR' || detail.trans_type === 'R') ? 'CR' : 'DR';
                        const lineMbno = detail.mbno || null;

                        // Member-less (head-only) lines use member 0, the ledger convention, and a journal is a
                        // non-cash transfer so its payment mode is 'J' (the voucher's cash/transfer mode does not apply).
                        await queryRunner.query(`
                            INSERT INTO ledger (
                                trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type,
                                trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                                narration, username, ledgerid
                            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'JV', $10, 0, $11, $12, $13)
                        `, [
                            nextTransNo++, journalPostDate, drcr, headCode, lineMbno ?? 0,
                            detail.acc_no || 0, detail.acc_type || 'JV',
                            amt, voucherNo, 'J',
                            detail.narration || header.description, postedBy, nextLedgerId++
                        ]);

                        // ES-695: a Member Balance Transfer also writes its Cash Book transfer lines (DR = payment by transfer,
                        // CR = receipt by transfer), as it did when it was posted directly. Reverse removes them by voucher number.
                        if (header.sourceModule === MEMBER_BALANCE_TRANSFER_SOURCE_MODULE) {
                            await queryRunner.query(`
                                INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no, username)
                                VALUES ($1, $2, 0, $3, 0, $4, $5, $6, $7)
                            `, [headCode, detail.narration || header.description, drcr === 'CR' ? amt : 0, drcr === 'DR' ? amt : 0, journalPostDate, voucherNo, postedBy]);
                        }

                        if (lineMbno) {
                            const balCol = this.getBalanceColumn(headCode);
                            if (balCol && this.movesMemberBalance(headCode, detail.acc_type)) {
                                const moved = await applyMemberBalanceLine(queryRunner, {
                                    mbno: lineMbno, voucherNo, headCode, balCol, side: drcr, amount: amt, enforceCover: false,
                                });
                                this.logger.log(`Journal balance ${balCol.col}: ${moved.before} → ${moved.after} for mbno ${lineMbno}`);
                            }
                        }
                    }
                }

                // ES-608: a receipt / payment is posted on ITS OWN date (not on whatever day it happens to be passed) and is
                // tagged R / P in the ledger, as every other receipt / payment row is. Posting into a day that has since
                // been closed is refused with a clear message instead of changing the books of a closed day.
                const voucherKindForPosting = String(header.voucherType || '').toUpperCase();
                const isReceiptOrPayment = voucherKindForPosting === 'RECEIPT' || voucherKindForPosting === 'PAYMENT';
                let postDate = fallbackDay;
                if (isReceiptOrPayment && header.voucherDate && !isNaN(new Date(header.voucherDate).getTime())) {
                    postDate = new Date(header.voucherDate);
                    try {
                        await assertPostingDateOpen(queryRunner, postDate);
                    } catch (e: any) {
                        throw new BadRequestException(
                            `Voucher ${voucherNo} is dated ${formatDateForDB(postDate)} and that day is closed. Reject (delete) it and enter it again on an open date.`);
                    }
                }
                const isDemandReceipt = voucherKindForPosting === 'RECEIPT' && /RECEIPT_TYPE:DEMAND/.test(header.remarks || '');
                const ledgerVchrType = isDemandReceipt ? 'D' : voucherKindForPosting === 'RECEIPT' ? 'R' : voucherKindForPosting === 'PAYMENT' ? 'P' : 'JV';

                // ES-551: before the ledger ids are locked, so the loan work does not hold up other postings (ES-497)
                if (voucherKindForPosting === 'RECEIPT' && header.memberId) {
                    const credits = details.filter((d: any) => ['CR', 'R'].includes(String(d.trans_type || '').trim().toUpperCase()));
                    if (credits.some((d: any) => ['A1002', 'A1047'].includes(String(d.code).trim().toUpperCase()) || ALL_LOAN_INTEREST_HEADS.includes(String(d.code).trim().toUpperCase()))) {
                        const dm = isDemandReceipt ? String(header.remarks || '').match(/DEMAND_MONTH:([A-Za-z0-9]+)\|DEMAND_YEAR:(\d{4})/) : null;
                        const names = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
                        receiptOnLoans = await this.loanRepaymentService.applyReceiptToLoans(queryRunner, {
                            voucherNo, mbno: String(header.memberId), asOf: postDate, postedBy, source: dm ? 'DEMAND' : 'CASH',
                            month: dm ? names.indexOf(dm[1].toUpperCase().slice(0, 3)) + 1 || Number(dm[1]) : undefined, year: dm ? Number(dm[2]) : undefined,
                            lines: credits.map((d: any) => ({ code: d.code, accType: d.acc_type, amount: parseMoney(d.trans_amt) })),
                        });
                    }
                }

                await takeLedgerIds(); // ES-497
                for (const detail of (isJournalVoucher ? [] : details)) {
                    const amt = parseMoney(detail.trans_amt);
                    const headCode = detail.code; // checked above: never empty (ES-415)
                    // BUG FIX: was hardcoded 'P' for all entries — a Receipt entry (trans_type='R')
                    // was being posted to the ledger as a Payment, corrupting debit/credit balances.
                    // Now uses the actual trans_type from the transactions table row.
                    const entryTransType = detail.trans_type || 'P';

                    // Ledger Insert. ES-49: this used to run only `if (header.memberId)`, so a voucher
                    // with no member passed "successfully" yet never reached the ledger and the head's
                    // General Ledger balance never moved. Member-less rows follow the existing ledger
                    // convention: mbno 0, acc_no 0, acc_type 'OTH'.
                    const isMemberVoucher = !!header.memberId;
                    this.logger.log(`Posting ledger: member ${header.memberId || 0}, Code: ${headCode}, Type: ${entryTransType}`);
                    await queryRunner.query(`
                        INSERT INTO ledger (
                            trans_no, trans_date, trans_type, code, mbno,
                            trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance,
                            narration, username, ledgerid, acc_no, acc_type
                        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                    `, [
                        nextTransNo++, postDate, entryTransType, headCode, header.memberId || 0,
                        amt, voucherNo, ledgerVchrType, mode, 0,
                        detail.narration || header.description, postedBy, nextLedgerId++,
                        // ES-611: the RD serial number staged on the line is kept as the account number
                        Number(detail.acc_no) > 0 ? detail.acc_no : (isMemberVoucher ? null : 0),
                        // ES-50: keep the account type staged on the line (CINH for cash, BANK for a bank leg)
                        detail.acc_type || (isMemberVoucher ? null : 'OTH')
                    ]);

                    // ES-605: a receipt / payment line on a member head moves the member's balance exactly like the same
                    // line in a journal (loan heads, CD, share) — a loan recovery lowers the loan, a deposit raises the CD.
                    if (isReceiptOrPayment && header.memberId && detail.mbno) {
                        const balCol = this.getBalanceColumn(headCode);
                        if (balCol && this.movesMemberBalance(headCode, detail.acc_type)) {
                            const drcr = (entryTransType === 'CR' || entryTransType === 'R') ? 'CR' : 'DR';
                            const moved = await applyMemberBalanceLine(queryRunner, {
                                mbno: detail.mbno, voucherNo, headCode, balCol, side: drcr, amount: amt, enforceCover: true,
                            });
                            this.logger.log(`${voucherKindForPosting} balance ${balCol.col}: ${moved.before} → ${moved.after} for mbno ${detail.mbno}`);
                        }
                    }

                    // Cashbook Insert. ES-51: every line used to be written as a PAYMENT, so receipts were
                    // recorded as payments. The Cash Book is head-wise: each voucher line appears once, on
                    // the head that explains the money, as a receipt (Receipt voucher) or a payment (Payment
                    // voucher). The balancing cash/bank line is not a separate cashbook entry (the report
                    // nets receipts minus payments across heads, so counting it would double the amount).
                    const voucherKind = String(header.voucherType || '').toUpperCase();
                    const lineIsCredit = ['CR', 'R'].includes(String(entryTransType).trim().toUpperCase());
                    let rcash = 0, rtransfer = 0, pcash = 0, ptransfer = 0;
                    if (voucherKind === 'RECEIPT' || voucherKind === 'PAYMENT') {
                        const isBalancingLeg = voucherKind === 'RECEIPT' ? !lineIsCredit : lineIsCredit;
                        if (isBalancingLeg) continue;
                        if (voucherKind === 'RECEIPT') { if (mode === 'C') rcash = amt; else rtransfer = amt; }
                        else { if (mode === 'C') pcash = amt; else ptransfer = amt; }
                    } else {
                        // Other voucher kinds keep the previous behaviour.
                        if (mode === 'C') pcash = amt; else ptransfer = amt;
                    }

                    await queryRunner.query(`
                        INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no, username)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    `, [headCode, detail.narration || header.description, rcash, rtransfer, pcash, ptransfer, postDate, voucherNo, postedBy]);
                }
            }

            // ES-551: loan heads on a receipt voucher also pay the member's loans, and money above the dues is recorded
            if (receiptOnLoans) {
                receiptOnLoans.forEach(r => this.logger.log(`Receipt ${voucherNo}: loan ${r.loancaseno} principal ${r.principal}, interest ${r.interest}, above the dues ${r.excess}`));
            }

            // ES-1109: an RD/CD counter payment or withdrawal that was reversed and is passed again gets its instalment month /
            // balance event back (what Reverse removed); a first pass has nothing undone and does nothing here.
            if (header.remarks === RD_COUNTER_REMARKS || header.remarks === RD_WITHDRAWAL_REMARKS) {
                await reapplyRdVoucherEffects(queryRunner, voucherNo, header.remarks);
            }

            // A passed demand receipt (D voucher) also marks the member's demand for that month as posted
            if (header.voucherType === 'RECEIPT' && /RECEIPT_TYPE:DEMAND/.test(header.remarks || '')) {
                await this.applyDemandReceipt(queryRunner, voucherNo, header, details, postedBy);
            }

            // 8. Update Voucher and Transaction flags
            this.logger.log(`Finalizing voucher status: ${voucherNo}`);
            await queryRunner.query(`UPDATE vouchers SET status = 'POSTED', "authorizedAt" = NOW() WHERE "voucherNumber" = $1`, [voucherNo]);
            await queryRunner.query(`UPDATE transactions SET pass_flag = 'Y' WHERE receipt_vchr_no = $1`, [voucherNo]);

            // ES-850: refuse (and roll back) any pass that leaves this voucher's ledger one-sided.
            await assertVoucherBalanced(queryRunner, voucherNo);

            await queryRunner.commitTransaction();
            this.logger.log(`Transaction passed successfully: ${voucherNo}`);
            AuditLogService.record('VOUCHER_PASSED', postedBy, `Voucher ${voucherNo} passed`); // ES-910

            // ES-1034: an NR Repayment voucher is a payment on the loan too; a next-month early closure waiting on it may now be passed.
            // After the commit, and never able to fail the pass that is already done.
            if (header.sourceModule === LOAN_REPAYMENT_SOURCE_MODULE) {
                try {
                    const h = await this.dataSource.query(`SELECT mbno::text AS mbno, loancaseno::text AS loancaseno FROM loan_repayment_holds WHERE voucher_no = $1`, [voucherNo]);
                    if (h[0]) await this.loanRepaymentService.runAfterPaymentHooks(h[0].mbno, h[0].loancaseno);
                } catch { /* logged by the hook */ }
            }
            for (const r of receiptOnLoans ?? []) { // ES-551
                try { await this.loanRepaymentService.runAfterPaymentHooks(String(header.memberId), r.loancaseno); } catch { /* logged by the hook */ }
            }

            return {
                success: true,
                message: 'Transaction posted successfully',
                ...(consolidationSummary ? { consolidation: consolidationSummary } : {}),
                ...(reagreementSummary ? { reagreement: reagreementSummary } : {}),
                ...(earlyClosureSummary ? { earlyClosure: earlyClosureSummary } : {}),
                ...(repaymentSummary ? { repayment: repaymentSummary } : {}),
                ...(receiptOnLoans?.length ? { loanReceipts: receiptOnLoans } : {}),
            };

        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            logCaught(this.logger, `Posting failed`, error);
            throw error instanceof HttpException ? error : new Error('Failed to post transaction: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    /** ES-749: the audit table is shared with rejected vouchers (ES-635). */
    private ensureReversalAuditTable(): Promise<void> {
        return ensureVoucherAuditTable(this.dataSource);
    }

    /**
     * ES-749: a reversal DELETEs the ledger, cash book, loan and demand rows of the voucher so it can be corrected and
     * passed again. Before anything is removed, a copy of every row (and the member balances about to change) is kept
     * here, in the same transaction: who reversed which voucher, when, why, and exactly what it contained.
     * If the copy can not be written the reversal does not happen.
     */
    private async archiveBeforeReverse(queryRunner: QueryRunner, voucherNo: string, header: any, reversedBy: string, reason?: string): Promise<void> {
        const rows = async (sql: string, params: any[]) => (await queryRunner.query(sql, params))[0]?.r ?? [];
        const loanCaseNo = ((header.remarks || '').match(/LOAN_CASE:([^|]+)/) || [])[1] || null;
        const snapshot: Record<string, any> = {
            voucher: header,
            ledger: await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.ledgerid), '[]'::jsonb) AS r FROM ledger l WHERE l.receipt_vchr_no = $1`, [voucherNo]),
            tblcashbook: await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(c)), '[]'::jsonb) AS r FROM tblcashbook c WHERE c.voucher_no = $1`, [voucherNo]),
            transactions: await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.trans_no), '[]'::jsonb) AS r FROM transactions t WHERE t.receipt_vchr_no = $1`, [voucherNo]),
            demand_receipt: await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(d)), '[]'::jsonb) AS r FROM demand_receipt d WHERE d.receipt_vchr_no = $1`, [voucherNo]),
            demand_master: await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(d)), '[]'::jsonb) AS r FROM demand_master d WHERE d.receipt_vchr_no = $1 AND d.sd = 'H'`, [voucherNo]),
            // the member balances as they were before the reversal changes them
            member_balances_before: await rows(
                `SELECT COALESCE(jsonb_agg(to_jsonb(m)), '[]'::jsonb) AS r FROM member_balances m
                  WHERE m.mbno::text IN (SELECT DISTINCT mbno::text FROM transactions WHERE receipt_vchr_no = $1 AND mbno IS NOT NULL)`, [voucherNo]),
        };
        if (loanCaseNo) {
            snapshot.loan_master = await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(m)), '[]'::jsonb) AS r FROM loan_master m WHERE m.loancaseno::text = $1`, [loanCaseNo]);
            snapshot.loan_schedule_versions = await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(s)), '[]'::jsonb) AS r FROM loan_schedule_versions s WHERE s.loancaseno::text = $1`, [loanCaseNo]);
            snapshot.loan_rb_schedule = await rows(`SELECT COALESCE(jsonb_agg(to_jsonb(s)), '[]'::jsonb) AS r FROM loan_rb_schedule s WHERE s.loancaseno::text = $1`, [loanCaseNo]);
        }
        await queryRunner.query(
            `INSERT INTO voucher_reversal_audit (voucher_no, voucher_type, voucher_date, total_amount, loan_case_no, reversed_by, reason, snapshot, action)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'REVERSED')`,
            [voucherNo, header.voucherType ?? null, header.voucherDate ?? null, header.totalAmount ?? null, loanCaseNo,
             reversedBy, reason ? String(reason).slice(0, 500) : null, JSON.stringify(snapshot)],
        );
    }

    /**
     * ES-820: refuses the reversal of a loan disbursement when the loan has moved on since it was passed.
     * Checks, for the loan case of the voucher: repayments in loan_repayment_ledger, a repayment or early-closure voucher
     * that is pending or already posted (loan_repayment_holds / loan_early_closure_holds), and a later loan that absorbed
     * this one (loan_master.consolidated_into_loancaseno). The old loans THIS disbursement absorbed are not a blocker:
     * undoing that is the ES-819 part of the reversal.
     */
    private async assertLoanUntouchedForReverse(queryRunner: QueryRunner, voucherNo: string, loanCaseNo: string): Promise<void> {
        const state = await queryRunner.query(
            `SELECT m.mbno, m.loantype, m.consolidated_into_loancaseno::text AS absorbed_into,
                    (SELECT COUNT(*) FROM loan_repayment_ledger r
                      WHERE r.loancaseno::text = $1 AND r.mbno = m.mbno AND r.loantype = m.loantype)::int AS repayments
               FROM loan_master m WHERE m.loancaseno::text = $1`,
            [loanCaseNo],
        );
        const loan = state?.[0];
        if (!loan) return; // never activated in loan_master: nothing can depend on it
        const refuse = (why: string) => {
            throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: loan ${loanCaseNo} ${why}`);
        };
        if (loan.absorbed_into) {
            refuse(`has been consolidated into loan ${loan.absorbed_into}. Reverse that loan's disbursement first.`);
        }
        if ((parseInt(loan.repayments, 10) || 0) > 0) {
            refuse(`already has ${loan.repayments} repayment(s) posted. A loan with repayments cannot be reversed; use early closure or correct it with support.`);
        }
        for (const [table, label] of [['loan_repayment_holds', 'repayment'], ['loan_early_closure_holds', 'early-closure']] as const) {
            const exists = await queryRunner.query(`SELECT to_regclass('public.${table}') IS NOT NULL AS ok`);
            if (!exists?.[0]?.ok) continue;
            const hold = await queryRunner.query(
                `SELECT voucher_no, status FROM ${table}
                  WHERE loancaseno::text = $1 AND mbno::text = $2 AND status <> 'CANCELLED' LIMIT 1`,
                [loanCaseNo, String(loan.mbno)],
            );
            if (hold?.length) refuse(`has a ${label} voucher (${hold[0].voucher_no}, ${hold[0].status}). Cancel it or pass and handle it first.`);
        }
    }

    /**
     * Reverse Transaction - Rollback Posting
     */
    async reverseTransaction(voucherNo: string, reversedBy: string = 'admin', reason?: string) {
        await this.ensureReversalAuditTable(); // ES-749: outside the transaction, so the DDL is committed on its own
        const queryRunner = this.dataSource.createQueryRunner();

        try {
            await queryRunner.connect();
            await queryRunner.startTransaction();

            this.logger.log(`Reversing Transaction: ${voucherNo}`);

            // 1. Fetch voucher metadata
            // ES-446: locked, so Pass and Reverse (or two Reverses) of one voucher can not overlap
            const voucherQuery = `SELECT * FROM vouchers WHERE "voucherNumber" = $1 AND status = 'POSTED' FOR UPDATE`;
            const headerResult = await queryRunner.query(voucherQuery, [voucherNo]);
            if (headerResult.length === 0) {
                throw new BadRequestException('Voucher header not found or is not in POSTED status');
            }
            const header = headerResult[0];

            // ES-556: a passed early closure zeroed the loan and used RD/Share; it is not undone by the generic reversal.
            if (header.sourceModule === EARLY_CLOSURE_SOURCE_MODULE) {
                throw new BadRequestException(
                    `Voucher ${voucherNo} is a posted loan early closure and cannot be reversed here. Please contact support to reopen the loan.`);
            }

            // ES-831: a payroll posting (Updation Ledger Posting) also moved loan balances, repayments and member balances,
            // which the generic reversal does not undo, so it is refused with a clear message instead of half undoing it.
            if (String(header.remarks ?? '').startsWith('PAYROLL_POSTING:')) {
                throw new BadRequestException(
                    `Voucher ${voucherNo} is a payroll posting (Updation Ledger Posting) that also updated loans and member balances, so it cannot be reversed here. Please contact support.`);
            }

            // ES-1146: an RD/CD year-closing interest voucher is tied to the closed year, the roll-forward and the member's balance;
            // reversing only the ledger would leave the year closed with the interest still in the closing balance.
            if (header.remarks === 'RD_CD_INTEREST') {
                throw new BadRequestException(
                    `Voucher ${voucherNo} is the RD/CD year-closing interest of a closed year and cannot be reversed here. Please contact support to reopen the year.`);
            }

            // ES-749: keep a copy of everything this reversal is about to remove (all paths below, re-agreement included)
            await this.archiveBeforeReverse(queryRunner, voucherNo, header, reversedBy, reason);

            // ES-558: a loan repayment is undone by its own service and waits in Past Transaction again.
            if (header.sourceModule === LOAN_REPAYMENT_SOURCE_MODULE) {
                const undone = await this.repaymentHold!.reverseInTransaction(queryRunner, voucherNo);
                await queryRunner.query(`UPDATE vouchers SET status = 'PENDING', "authorizedAt" = NULL WHERE "voucherNumber" = $1`, [voucherNo]);
                await queryRunner.query(`UPDATE transactions SET pass_flag = 'N' WHERE receipt_vchr_no = $1`, [voucherNo]);
                await queryRunner.commitTransaction();
                this.logger.log(`Loan repayment reversed: ${voucherNo}`);
                AuditLogService.record('VOUCHER_REVERSED', reversedBy, `Loan repayment ${voucherNo} reversed${reason ? ': ' + String(reason).slice(0, 200) : ''}`); // ES-910
                return { success: true, message: 'Loan repayment reversed and moved back to pending status', repayment: undone };
            }

            // ES-844: an RD/CD counter payment or withdrawal also changed the RD instalment ledger / balance events;
            // put those back too (or refuse, with the reason, when that is not possible), in this same transaction.
            if (header.remarks === RD_COUNTER_REMARKS || header.remarks === RD_WITHDRAWAL_REMARKS) {
                await undoRdVoucherEffects(queryRunner, voucherNo, header.remarks, Number(header.totalAmount) || 0);
            }

            // Re-agreement vouchers are undone by the re-agreement service (new case out, old case back).
            if (header.sourceModule === 'LOAN_REAGREEMENT' || /REAGREEMENT:\d+/.test(header.remarks || '')) {
                const undone = await this.reagreementService!.reverseInTransaction(queryRunner, voucherNo, reversedBy);
                await queryRunner.query(`UPDATE vouchers SET status = 'PENDING', "authorizedAt" = NULL WHERE "voucherNumber" = $1`, [voucherNo]);
                await queryRunner.query(`UPDATE transactions SET pass_flag = 'N' WHERE receipt_vchr_no = $1`, [voucherNo]);
                await queryRunner.commitTransaction();
                this.logger.log(`Re-agreement reversed: ${voucherNo}`);
                return { success: true, message: 'Re-agreement reversed and moved back to pending status', reagreement: undone };
            }

            // 2. Extract loan case no, if any.
            // BUG FIX: this used to throw ('Voucher metadata missing for reversal') whenever the voucher
            // wasn't a loan disbursement, so every other voucher type posted through Pass Transactions —
            // Journal Transfer, Receipt/Payment, Saving, Compulsory Deposit — could never be reversed.
            // LOAN_CASE is only present on loan-disbursement vouchers; the loan-specific rollback below
            // runs only when it exists, and everything else takes the generic undo.
            const remarksMatch = (header.remarks || '').match(/LOAN_CASE:([^|]+)/);
            const loanCaseNo = remarksMatch ? remarksMatch[1] : null;

            // ES-820: a disbursement can only be reversed while the loan is untouched. Reversing deletes the loan, so a loan
            // that already has repayments, a repayment / early-closure voucher, or that a later loan has absorbed would be
            // left with rows pointing at a loan that no longer exists. Refused here, before anything is removed.
            if (loanCaseNo) {
                await this.assertLoanUntouchedForReverse(queryRunner, voucherNo, loanCaseNo);
            }

            // ES-577: the RD/CD money a loan disbursement credited to the member (the RD shortfall and any cleared negative
            // RD, both ledger L1004 / CD credits) went into the member's RD/CD balance, so reversing the disbursement
            // takes it out again. Read BEFORE the ledger rows are deleted below.
            if (loanCaseNo) {
                const rdCredits = await queryRunner.query(
                    `SELECT mbno, trans_amt FROM ledger
                      WHERE receipt_vchr_no = $1 AND TRIM(code) = 'L1004' AND acc_type = 'CD' AND UPPER(TRIM(trans_type)) IN ('CR', 'R')`,
                    [voucherNo],
                );
                const byMember = new Map<string, number>();
                for (const row of rdCredits || []) {
                    byMember.set(String(row.mbno), round2((byMember.get(String(row.mbno)) || 0) + (parseFloat(row.trans_amt) || 0)));
                }
                for (const [mbnoKey, amount] of byMember) {
                    if (!(amount > 0)) continue;
                    await queryRunner.query(
                        `UPDATE member_balances SET compulsory_deposit = COALESCE(compulsory_deposit, 0) - $1 WHERE mbno::numeric = $2::numeric`,
                        [amount, mbnoKey],
                    );
                }

                // ES-819: the share shortfall withheld at Pass was credited to member_balances.shares (Share GL head, acc_type SHR).
                // Reverse used to leave it there, so the member kept shares the reversed loan had paid in.
                const shareCredits = await queryRunner.query(
                    `SELECT mbno, trans_amt FROM ledger
                      WHERE receipt_vchr_no = $1 AND acc_type = 'SHR' AND UPPER(TRIM(trans_type)) IN ('CR', 'R')`,
                    [voucherNo],
                );
                const sharesByMember = new Map<string, number>();
                for (const row of shareCredits || []) {
                    sharesByMember.set(String(row.mbno), round2((sharesByMember.get(String(row.mbno)) || 0) + (parseFloat(row.trans_amt) || 0)));
                }
                for (const [mbnoKey, amount] of sharesByMember) {
                    if (!(amount > 0)) continue;
                    await queryRunner.query(
                        `UPDATE member_balances SET shares = COALESCE(shares, 0) - $1 WHERE mbno::numeric = $2::numeric`,
                        [amount, mbnoKey],
                    );
                }
            }

            // 3. Remove from Ledger
            await queryRunner.query(`DELETE FROM ledger WHERE "receipt_vchr_no" = $1`, [voucherNo]);

            // 4. Remove from tblcashbook (If voucher_no exists there, but archive suggests it doesn't)
            // For now, if tblcashbook has no unique identifier linked to voucher, it's hard to reverse selectively.
            // Some legacy systems use date + headcode + amount.
            // await queryRunner.query(`DELETE FROM tblcashbook WHERE "vchr_no" = $1`, [voucherNo]);

            // 5. Remove/Deactivate from loan_master (and its RB schedule, so a
            // reversed-then-repassed loan gets a fresh schedule, not a stale one)
            if (loanCaseNo) {
                // ES-630: the disbursement's Cash Book lines carry the voucher number now, so a reversal takes them out too.
                await queryRunner.query(`DELETE FROM tblcashbook WHERE voucher_no = $1`, [voucherNo]);
                // Read the loan row BEFORE deleting it — need mbno/loantype/loan_amt
                // to undo the member_balances increment made at disbursement.
                const loanRows = await queryRunner.query(
                    `SELECT mbno, loantype, loan_amt FROM loan_master WHERE loancaseno::text = $1`,
                    [loanCaseNo]
                );
                // ES-819: when this disbursement consolidated older cases of the member (Pass zeroed each one's balance, linked it
                // to this case and wrote a "Consolidated into" ledger row), every one of them is brought back here. Done before the
                // new case is deleted. consolidatedPrincipal is the old balances Pass folded in: they were already part of the
                // member's loan balance, so they were NOT added to member_balances again, and must not be taken out of it now.
                let consolidatedPrincipal = 0;
                if (loanRows[0]) {
                    const oldCases = await queryRunner.query(
                        `SELECT loancaseno::text AS loancaseno, payment_date FROM loan_master
                          WHERE consolidated_into_loancaseno::text = $1 AND mbno = $2 AND loantype = $3 FOR UPDATE`,
                        [loanCaseNo, loanRows[0].mbno, loanRows[0].loantype],
                    );
                    for (const old of oldCases) {
                        const removed = await queryRunner.query(
                            `DELETE FROM loan_repayment_ledger
                              WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3
                                AND narration LIKE $4 RETURNING principal_amount, payment_date`,
                            [old.loancaseno, loanRows[0].mbno, loanRows[0].loantype, `Consolidated into loan case ${loanCaseNo} (%`],
                        );
                        const removedRows = Array.isArray(removed?.[0]) ? removed[0] : removed;
                        if (!removedRows || removedRows.length === 0) {
                            throw new BadRequestException(
                                `Voucher ${voucherNo} cannot be reversed: old loan ${old.loancaseno} was consolidated into this case but its "Consolidated into" ledger row is missing, so its balance can not be restored. Please contact support.`);
                        }
                        const folded = round2(removedRows.reduce((s: number, r: any) => s + (parseFloat(r.principal_amount) || 0), 0));
                        // Pass folded in the balance MINUS any payroll-lag principal already collected on the case (that lag
                        // money stays in the ledger as its own rows), so the lag is put back to get the balance before Pass.
                        const lagRows = await queryRunner.query(
                            `SELECT COALESCE(SUM(principal_amount), 0) AS lag FROM loan_repayment_ledger
                              WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3 AND is_payroll_lag_credit = true
                                AND payment_date <= $4::date
                                AND payment_date >= COALESCE(
                                      (SELECT MAX(effective_date) FROM loan_schedule_versions
                                        WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3 AND effective_date <= $4::date),
                                      $5::date)`,
                            [old.loancaseno, loanRows[0].mbno, loanRows[0].loantype, removedRows[0].payment_date, old.payment_date],
                        );
                        const lag = round2(parseFloat(lagRows[0]?.lag) || 0);
                        await queryRunner.query(
                            `UPDATE loan_master SET balance = $1, consolidated_into_loancaseno = NULL
                              WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                            [round2(folded + lag), old.loancaseno, loanRows[0].mbno, loanRows[0].loantype],
                        );
                        // loan_amt = old balances + sanctioned - lag, and Pass added sanctioned - lag to the member balance,
                        // so what Pass did NOT add is exactly the old balances as they were (folded principal + lag).
                        consolidatedPrincipal = round2(consolidatedPrincipal + folded + lag);
                        this.logger.log(`ES-819: old case ${old.loancaseno} restored to balance ₹${round2(folded + lag)} (consolidation into ${loanCaseNo} undone)`);
                    }
                }
                if (loanRows[0]) {
                    // ES-688: the RD addition the disbursement made to the member's RD timeline is taken back too
                    await this.rdBalanceEventsService.removeLoanAddition(String(loanRows[0].mbno), String(loanCaseNo), queryRunner);
                    await queryRunner.query(
                        `DELETE FROM loan_schedule_versions WHERE mbno=$1 AND loantype=$2 AND loancaseno::text=$3`,
                        [loanRows[0].mbno, loanRows[0].loantype, loanCaseNo],
                    );
                    await queryRunner.query(
                        `DELETE FROM loan_rb_schedule WHERE mbno=$1 AND loantype=$2 AND loancaseno::text=$3`,
                        [loanRows[0].mbno, loanRows[0].loantype, loanCaseNo],
                    );
                }
                await queryRunner.query(`DELETE FROM loan_master WHERE "loancaseno"::text = $1`, [loanCaseNo]);

                // A reversed disbursement means the loan no longer exists, so its RD
                // lock (Loan Against RD only; a no-op for every other loan) goes too.
                await (this.rdLienService ?? new RdLienService(
                    this.dataSource, this.rdBalanceEventsService, new RdRulesService(this.dataSource),
                )).release(String(loanCaseNo), reversedBy, 'DISBURSEMENT REVERSED', queryRunner);
                // ES-819: Loan Against RD — the locks Pass released on the absorbed old cases are made active again.
                if (loanRows[0]) {
                    await (this.rdLienService ?? new RdLienService(
                        this.dataSource, this.rdBalanceEventsService, new RdRulesService(this.dataSource),
                    )).reinstateConsolidated(String(loanRows[0].mbno), String(loanCaseNo), queryRunner);
                }

                if (loanRows.length > 0) {
                    const loan = loanRows[0];
                    const isEmergencyLoan = (['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes((loan.loantype || '').toUpperCase())
                        || (loan.loantype || '').toUpperCase().includes('EMERGENCY'));
                    const balanceCol = isEmergencyLoan ? 'emergency_loan_balance' : 'regularloan';
                    // ES-824: take back exactly what the disbursement added. A balance lower than that is an inconsistency
                    // that must be seen and fixed, not hidden by clamping it to 0.
                    const balRow = await queryRunner.query(
                        `SELECT COALESCE(${balanceCol}, 0) AS bal FROM member_balances WHERE mbno = $1 FOR UPDATE`, [loan.mbno]);
                    // ES-819: loan_amt of a consolidating loan is the COMBINED principal; Pass added only the new money
                    // (combined minus what it folded in from the old cases) to the member's balance.
                    const loanAmt = round2((parseFloat(loan.loan_amt) || 0) - consolidatedPrincipal);
                    const curBal = balRow.length ? parseFloat(balRow[0].bal) || 0 : 0;
                    if (curBal - loanAmt < -0.005) {
                        throw new BadRequestException(
                            `Voucher ${voucherNo} cannot be reversed: member ${loan.mbno}'s loan balance is ₹${curBal.toFixed(2)}, less than the ₹${loanAmt.toFixed(2)} this disbursement added. The member's balance is out of step with the loan; correct it first.`);
                    }
                    await queryRunner.query(
                        `UPDATE member_balances SET ${balanceCol} = COALESCE(${balanceCol}, 0) - $1 WHERE mbno = $2`,
                        [loanAmt, loan.mbno]
                    );
                }
            } else {
                // 5b. Generic / journal voucher — undo the member_balances change the posting applied, by
                // replaying the same head→column mapping (getBalanceColumn) and inverting the DR/CR delta,
                // and drop any Cash Book lines this voucher wrote.
                // ES-780: the bulk RD/CD post stages its member lines with no head or account type, so there was nothing to
                // replay and the balance stayed raised. They are named here (old vouchers too), which also lets it be passed again.
                if (header.remarks === 'CD_POSTING' || header.remarks === 'CD_CHARGE') {
                    await queryRunner.query(
                        `UPDATE transactions SET code = 'L1004', acc_type = 'CD'
                          WHERE receipt_vchr_no = $1 AND mbno IS NOT NULL AND COALESCE(TRIM(code), '') = ''`,
                        [voucherNo]);
                }
                const staged = await queryRunner.query(
                    `SELECT mbno, code, trans_type, trans_amt, acc_type FROM transactions WHERE receipt_vchr_no = $1`,
                    [voucherNo]
                );
                const reversalKind = String(header.voucherType || '').toUpperCase();
                const movesBalances = reversalKind === 'JOURNAL' || reversalKind === 'RECEIPT' || reversalKind === 'PAYMENT'; // ES-605
                for (const detail of staged) {
                    // Journal, receipt and payment postings move member balances (see passTransaction).
                    if (!movesBalances || !detail.mbno) continue;
                    const balCol = this.getBalanceColumn(detail.code);
                    if (!balCol) continue;
                    // Same rule as posting: a CD / share line only moved the balance if it was staged with its CD / SHR type
                    // (journals posted before that existed were tagged JV and never moved it, so reversing must not either).
                    if (!this.movesMemberBalance(detail.code, detail.acc_type)) continue;
                    const drcr = (detail.trans_type === 'CR' || detail.trans_type === 'R') ? 'CR' : 'DR';
                    const amt = parseFloat(detail.trans_amt) || 0;
                    const balRes = await queryRunner.query(
                        `SELECT COALESCE(${balCol.col}, 0) as bal FROM member_balances WHERE mbno = $1 FOR UPDATE`, [detail.mbno] // ES-454
                    );
                    if (balRes.length === 0) continue;
                    const curBal = parseFloat(balRes[0].bal) || 0;
                    // Inverse of passTransaction's forward formula for this balance type.
                    const newBal = balCol.type === 'LIABILITY'
                        ? (drcr === 'CR' ? curBal - amt : curBal + amt)
                        : (drcr === 'CR' ? curBal + amt : curBal - amt);
                    // ES-837: reversing a deposit that the member has since paid out would leave the balance below zero
                    if (balCol.type === 'LIABILITY' && newBal < -0.005) {
                        throw new BadRequestException(
                            `Voucher ${voucherNo} cannot be reversed: member ${detail.mbno} holds only ₹${curBal.toFixed(2)} of ${balCol.col}, less than the ₹${amt.toFixed(2)} this voucher added (it has been paid out since).`);
                    }
                    // ES-1166: MD (L1002) and MD1 (L1045) share one column, so the combined balance can still look big enough
                    // when this head alone has been paid out. The member's net on THIS head must also stay at or above zero.
                    const hc = String(detail.code || '').trim().toUpperCase();
                    if (balCol.type === 'LIABILITY' && drcr === 'CR' && (hc === 'L1002' || hc === 'L1045')) {
                        const net = await queryRunner.query(
                            `SELECT COALESCE(SUM(CASE WHEN trans_type IN ('CR','R') THEN trans_amt ELSE -trans_amt END), 0) AS net
                               FROM ledger WHERE mbno = $1 AND code = $2`, [detail.mbno, hc]);
                        const headNet = parseFloat(net?.[0]?.net) || 0;
                        // this voucher's own ledger rows are already removed above, so headNet is what the head holds WITHOUT it
                        if (headNet < -0.005) {
                            throw new BadRequestException(
                                `Voucher ${voucherNo} cannot be reversed: member ${detail.mbno} holds only ₹${(headNet + amt).toFixed(2)} on ${hc}, less than the ₹${amt.toFixed(2)} this voucher added (it has been paid out since).`);
                        }
                    }
                    await queryRunner.query(
                        `UPDATE member_balances SET ${balCol.col} = $1 WHERE mbno = $2`,
                        [newBal, detail.mbno]
                    );
                    this.logger.log(`Reversed ${balCol.col}: ${curBal} → ${newBal} for mbno ${detail.mbno}`);
                }
                await queryRunner.query(`DELETE FROM tblcashbook WHERE voucher_no = $1`, [voucherNo]);
                if (reversalKind === 'RECEIPT') await this.loanRepaymentService.undoReceiptOnLoans(queryRunner, voucherNo); // ES-551
                if (/RECEIPT_TYPE:DEMAND/.test(header.remarks || '')) await this.undoDemandReceipt(queryRunner, voucherNo);
            }

            // 6. Reset Flags
            await queryRunner.query(`UPDATE vouchers SET status = 'PENDING', "authorizedAt" = NULL WHERE "voucherNumber" = $1`, [voucherNo]);
            await queryRunner.query(`UPDATE transactions SET pass_flag = 'N' WHERE receipt_vchr_no = $1`, [voucherNo]);
            if (loanCaseNo) {
                await queryRunner.query(`UPDATE loan_pending SET flg_paid = 'N' WHERE loancaseno::text = $1`, [loanCaseNo]);
            }

            await queryRunner.commitTransaction();
            this.logger.log(`Transaction reversed: ${voucherNo}`);
            AuditLogService.record('VOUCHER_REVERSED', reversedBy, `Voucher ${voucherNo} reversed${reason ? ': ' + String(reason).slice(0, 200) : ''}`); // ES-910

            return { success: true, message: 'Transaction reversed and moved back to pending status' };

        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            logCaught(this.logger, `Reversal failed`, error);
            throw error instanceof HttpException ? error : new Error('Failed to reverse transaction: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }


    /**
     * Demand Receipt (by hand): once a D voucher is passed, keep the legacy's trace of it in `demand_receipt`
     * (one row per head, with the demand year / month) and mark the member's demand for that month as posted, so the
     * month's bulk posting skips the member. A member with no demand row for that month gets one built from the
     * receipt rows (marked sd = 'H', by hand) so the month's demand lists show what was paid.
     */
    private async applyDemandReceipt(queryRunner: QueryRunner, voucherNo: string, header: any, details: any[], postedBy: string): Promise<void> {
        const m = String(header.remarks || '').match(/DEMAND_MONTH:([A-Za-z0-9]+)\|DEMAND_YEAR:(\d{4})/);
        if (!m) throw new BadRequestException(`Voucher ${voucherNo} is a demand receipt but has no demand month / year.`);
        const names = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
        const monthNo = names.indexOf(m[1].toUpperCase().slice(0, 3)) + 1 || Number(m[1]);
        const year = Number(m[2]);
        const mbno = header.memberId;
        if (!mbno || !(monthNo >= 1 && monthNo <= 12)) throw new BadRequestException(`Voucher ${voucherNo} has no valid member or demand month.`);

        const credits = details.filter(d => String(d.trans_type || '').toUpperCase() === 'CR');
        const sum = (types: string[]) => round2(credits.filter(d => types.includes(String(d.acc_type || '').toUpperCase()))
            .reduce((s, d) => s + (parseFloat(d.trans_amt) || 0), 0));
        const total = round2(credits.reduce((s, d) => s + (parseFloat(d.trans_amt) || 0), 0));
        const known = ['RLN', 'ELN', 'ALN', 'MLN', 'MD', 'MD1', 'SHR', 'CD', 'RD'];
        const others = round2(credits.filter(d => !known.includes(String(d.acc_type || '').toUpperCase()))
            .reduce((s, d) => s + (parseFloat(d.trans_amt) || 0), 0));

        // the legacy trace of the receipt itself
        const next = Number((await queryRunner.query(`SELECT COALESCE(MAX(trans_no), 0) + 1 AS n FROM demand_receipt`))[0].n);
        let transNo = next;
        for (const d of credits) {
            await queryRunner.query(
                `INSERT INTO demand_receipt (trans_no, trans_date, mbno, dyear, dmonth, code, trans_type, acc_no, acc_type, trans_amt,
                                             receipt_vchr_no, vchr_type, modeofpay, cheq_no, cheq_amt, cheq_date, bankname,
                                             pass_flag, cashier_flag, narration, username)
                 VALUES ($1, $2, $3, $4, $5, $6, 'CR', $7, $8, $9, $10, 'D', '', '', 0, NULL, '', 'Y', 'Y', 'Demand Receipt', $11)`,
                [transNo++, header.voucherDate, mbno, year, monthNo, d.code, Math.trunc(Number(d.acc_no) || 0), d.acc_type, d.trans_amt, voucherNo, postedBy]);
        }

        // ES-834: the RD/CD of the month is paid with this receipt, so its instalment is recorded here as the bulk posting does
        const rdPaid = sum(['CD', 'RD']);
        if (rdPaid > 0) await recordRdInstalmentFromDemand(queryRunner, mbno, monthNo, year, rdPaid, `${RD_FROM_RECEIPT} ${voucherNo}`, this.logger, true);

        const rows = await queryRunner.query(
            `SELECT demand_posted FROM demand_master WHERE mbno = $1 AND demand_for_year = $2 AND demand_for_month = $3 FOR UPDATE`,
            [mbno, year, monthNo]);
        if (rows.some((r: any) => String(r.demand_posted || 'N') === 'Y')) {
            throw new BadRequestException(`Member ${mbno}'s demand for ${m[1].toUpperCase()} ${year} is already posted.`);
        }
        if (rows.length > 0) {
            await queryRunner.query(
                // ES-1012: the receipt settles the month, so the open balance goes down by what was received (never below 0);
                // otherwise the Demand List / short recovery still showed it Unpaid and EMI reminders still went out.
                `UPDATE demand_master SET demand_posted = 'Y', passflag = 'Y', dmnd_post_date = $5::date, receipt_vchr_no = $4,
                        balance_for_month = GREATEST(0, COALESCE(balance_for_month, 0) - $6::numeric)
                  WHERE mbno = $1 AND demand_for_year = $2 AND demand_for_month = $3`,
                [mbno, year, monthNo, voucherNo, header.voucherDate, total]);
        } else {
            const office = await queryRunner.query(`SELECT officeno FROM member_master WHERE mbno = $1`, [mbno]);
            await queryRunner.query(
                `INSERT INTO demand_master (demand_for_year, demand_for_month, mbno, demand_posted, rln_amount, eln_amount, aln_amount, mln_amount,
                        rln_installment_amount, rln_interest, eln_installment_amount, eln_interest, aln_installment_amount, aln_interest,
                        mln_installment_amount, mln_interest, rd_amount, md_amount, md1_amount, cd_amount, shr_amount, bankcharge, sd,
                        balance_for_month, dmnd_gnrt_date, officeno, totaldemand, "OTHERS", receipt_vchr_no, dmnd_post_date, passflag, dmnd_srno)
                 VALUES ($1, $2, $3, 'Y', 0, 0, 0, 0, $4, 0, $5, 0, $6, 0, $7, 0, $8, $9, $10, $11, $12, 0, 'H',
                         0, $18::date, $13, $14, $15, $16, $18::date, 'Y', $17)`,
                [year, monthNo, mbno, sum(['RLN']), sum(['ELN']), sum(['ALN']), sum(['MLN']), sum(['RD']), sum(['MD']), sum(['MD1']),
                 sum(["CD"]), sum(["SHR"]), office[0]?.officeno ?? 0, total, others, voucherNo, 0, header.voucherDate]);
        }
    }

    /** Undo applyDemandReceipt: drop the trace rows, and un-post (or remove, if built by hand) the member's demand row. */
    private async undoDemandReceipt(queryRunner: QueryRunner, voucherNo: string): Promise<void> {
        // ES-1012: give back the open balance the receipt took off (capped at the month's total demand).
        const paid = Number((await queryRunner.query(
            `SELECT COALESCE(SUM(trans_amt), 0) AS t FROM demand_receipt WHERE receipt_vchr_no = $1`, [voucherNo]))[0]?.t) || 0;
        await queryRunner.query(`DELETE FROM demand_receipt WHERE receipt_vchr_no = $1`, [voucherNo]);
        await queryRunner.query(`DELETE FROM rd_installment_ledger WHERE narration = $1`, [`${RD_FROM_RECEIPT} ${voucherNo}`]); // ES-834
        await queryRunner.query(`DELETE FROM demand_master WHERE receipt_vchr_no = $1 AND sd = 'H'`, [voucherNo]);
        await queryRunner.query(
            `UPDATE demand_master SET demand_posted = 'N', passflag = 'N', dmnd_post_date = NULL, receipt_vchr_no = '',
                    balance_for_month = LEAST(COALESCE(totaldemand, 0), COALESCE(balance_for_month, 0) + $2::numeric)
              WHERE receipt_vchr_no = $1`,
            [voucherNo, paid]);
    }
    /**
     * Member-balance column moved by a posted journal line, keyed by the head code. Only the two loan
     * heads have one; every other head moves the ledger only.
     */
    private getBalanceColumn(headCode: string): { col: string; type: 'LIABILITY' | 'ASSET' } | null {
        const map: Record<string, { col: string; type: 'LIABILITY' | 'ASSET' }> = {
            'A1047': { col: 'emergency_loan_balance', type: 'ASSET' },
            'A1002': { col: 'regularloan', type: 'ASSET' },
            'L1004': { col: 'compulsory_deposit', type: 'LIABILITY' }, // settling a loan from CD debits it
            'L1001': { col: 'shares', type: 'LIABILITY' },            // ... and from share capital
            'L1002': { col: 'frsbalance', type: 'LIABILITY' },        // ES-835: MD (FRS-1)
            'L1045': { col: 'frsbalance', type: 'LIABILITY' },        // ES-835: MD1 (FRS-2)
        };
        return map[String(headCode || '').trim().toUpperCase()] || null;
    }

    /**
     * Whether a posted journal line moves the member's balance column. The loan heads always did. CD / share lines
     * only do when staged with their own account type (CD / SHR); older journals tagged 'JV' never moved it.
     */
    private movesMemberBalance(headCode: string, accType?: string | null): boolean {
        const code = String(headCode || '').trim().toUpperCase();
        if (code === 'L1004') return String(accType || '').toUpperCase() === 'CD';
        if (code === 'L1001') return String(accType || '').toUpperCase() === 'SHR';
        if (code === 'L1002') return String(accType || '').toUpperCase() === 'MD'; // ES-835
        if (code === 'L1045') return String(accType || '').toUpperCase() === 'MD1';
        return true;
    }
}
