import { assertNoPendingVoucher, lockLoanForPendingVoucher } from './loan-pending-voucher.util';
import { penalPrefixForLoanType } from './loan-rate-defaults.util';
import { computeApClosureInterest } from './loan-closure.util';
import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { assertOneOpenLoanType } from './loan-case-pick';
import { assertPostingDateOpen, postingDateAsDate, resolvePostingDate } from '../../shared/utils/posting-date';
import { DataSource, QueryRunner } from 'typeorm';
import { LoanEligibilityService } from './loan-eligibility.service';
import { RdBalanceEventsService } from '../../rd/services/rd-balance-events.service';
import { RdLienService } from '../../rd/services/rd-lien.service';
import { RdRulesService } from '../../rd/rd-rules.service';
import { LoanPaymentFlagService, LoanPaymentFlag } from './loan-payment-flag.service';
import { AuditLogService } from '../../../common/logging/audit.service';
import { ALL_LOAN_INTEREST_HEADS, interestHeadForLoanType, LOAN_INTEREST_PARENT_HEAD } from '../loan-interest-heads';
import { LoanRoundingMode, LOAN_ROUNDING_MODES, applyLoanRounding, installmentDueMonth, round2 } from './loan-rb-schedule.util';

/** ES-551: marks the repayment rows a receipt voucher wrote, so Reverse takes back exactly those. */
const RECEIPT_VOUCHER_NARRATION = 'Receipt voucher';

/**
 * ES-556: everything an early closure would post, frozen at quote time. The Past Transaction voucher keeps this and
 * Pass replays it, so the amount the employee agreed to is the amount that is posted (no recalculation, no penalty).
 */
export interface EarlyClosurePlan {
    mbno: string;
    loancaseno: string;
    loantype: string;
    quotedOn: string;
    finalClosureAmount: number;
    postedPrincipal: number;
    postedInterest: number;
    postedPenal: number;
    outstandingPrincipal: number;
    adjustment: number;
    adjustPayrollLag: boolean;
    nextMonth: boolean;
    nextMonthPrincipal: number;
    payrollLagRefundDue: number;
    payrollLagInterestRefundDue: number;
    /** loan_master.balance expected once the awaited EMI has been received. */
    expectedLoanBalance: number;
    rows: Array<{
        month: number; year: number; amount: number; principal: number; interest: number; penal: number;
        monthsOverdue: number; narration: string;
    }>;
}

export interface RepaymentDto {
    mbno: string;
    loancaseno: string;
    /** No longer used to target a payment — kept for backward compatibility
     *  with existing callers. Recovery order is always oldest-unpaid-first,
     *  decided server-side from loan_repayment_ledger history. */
    paymentMonth?: number;
    paymentYear?: number;
    paymentAmount: number;
    receiptNo?: string;
    /** ES-451: set by the HTTP door. When true, a receiptNo that is already recorded for this member's loan is refused
     *  instead of being posted a second time. Internal callers (legacy replay, scripts) leave it off: they reuse receipt
     *  numbers on purpose. */
    rejectDuplicateReceipt?: boolean;
    narration?: string;
    username?: string;
    /** Test-only clock override for simulating "today" during penal/overdue
     *  verification. The controller strips this outside non-production
     *  environments, so a real client can never backdate/forward-date an
     *  actual money-moving write. Omit in every real call; defaults to the
     *  real clock. */
    asOfDate?: Date;
    /** Optional disambiguator for the rare case where loancaseno collides
     *  across loan types for the same member (233 real members found this
     *  session — a legacy migration artifact, not a real duplicate case).
     *  Purely additive: omitted, this behaves exactly as before (picks
     *  whichever row the DB returns first, same as every existing caller
     *  including the live frontend). Passed, it disambiguates the initial
     *  read so a caller that already knows which type it means (like the
     *  Phase 2 replay script) can't be handed the wrong loan's balance. */
    loantype?: string;
    /** Where the money came from. 'DEMAND' = payroll deduction through the demand master: it is tied to its
     *  own demand month (paymentMonth / paymentYear, default: the month of asOfDate) and pays no same-month
     *  fee. Anything else (default) is 'CASH': oldest unpaid EMI first, same-month fee applies. */
    source?: 'DEMAND' | 'CASH';
    /** Explicit component replay used by the legacy separate-interest migration. */
    principalAmount?: number;
    interestAmount?: number;
    penalAmount?: number;
    /**
     * True only for the predecessor-loan EMI that was deducted after a
     * consolidation. It remains auditable in the ledger but must not reduce
     * this successor loan's balance or installment pools.
     */
    isPayrollLagCredit?: boolean;
}

/** Which of the three penal tiers an installment currently sits in. */
type PenalTier = 0 | 1 | 2;

/**
 * Loan Repayment through Past Transaction (ES-558): what one repayment will post, frozen when the voucher is raised.
 * Dues only: the amount is split penal -> interest -> principal, oldest installment first, and can never be more than
 * the dues (anything more is an early closure). Pass replays the rows; it does not recalculate the split.
 */
export interface RepaymentPlan {
    mbno: string;
    loancaseno: string;
    loantype: string;
    quotedOn: string;
    amount: number;
    principal: number;
    interest: number;
    penal: number;
    /** Everything the loan owed on the quote date (the amount is at most this). */
    dueTotal: number;
    /** loan_master.balance when the voucher was raised; Pass refuses if the loan moved. */
    expectedLoanBalance: number;
    receiptNo: string | null;
    rows: Array<{
        installmentNo: number; month: number; year: number; amount: number;
        principal: number; interest: number; penal: number; monthsOverdue: number; tier: number; narration: string;
    }>;
}

interface InstallmentStatus {
    installmentNo: number;
    dueDate: Date;
    monthlyPrincipal: number;
    monthlyInterest: number;
    principalPaid: number;
    interestPaid: number;
    principalDue: number;
    interestDue: number;
    /** Complete calendar months elapsed since the due month ended. 0 during tiers 0/1. */
    monthsOverdue: number;
    tier: PenalTier;
    penalDue: number;
    isFullyPaid: boolean;
    /** False for a genuinely future installment (only present when
     *  getInstallmentStatus was called with includeFuture) — interest and
     *  penal are never charged on these, only principal (prepayment) can
     *  apply. */
    isDue: boolean;
}

interface LoanScheduleVersion {
    effective_date: string | Date;
    first_due_month: string | Date;
    opening_principal: string | number;
    monthly_principal: string | number;
    installment_count: string | number;
    monthly_installment: string | number;
    annual_rate: string | number;
    delay_months: string | number;
    version_no: string | number;
    source: string;
}

/** Real number of days in a given month (year, 0-indexed month). */
function daysInMonth(year: number, month0: number): number {
    return new Date(year, month0 + 1, 0).getDate();
}

/**
 * Formats a Date as a plain YYYY-MM-DD string using its LOCAL calendar date —
 * never `.toISOString().split('T')[0]`, which converts to UTC first. In a
 * server running in a timezone ahead of UTC (IST, +5:30), that conversion
 * shifts a local midnight back across the day boundary, so a due date
 * genuinely built as "the 1st of the month" was being displayed as "the
 * 30th/31st of the previous month" — the underlying tier/penal math was
 * never affected (it never reads this string), only what got shown.
 */
function toLocalDateString(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/**
 * The three-tier grace/penal rule, evaluated once per installment. Both
 * getInstallmentStatus() below and executeEarlyClosure()'s separate
 * duplicated loop call this exact function, so the two code paths (the quote
 * calculateEarlyClosure shows an operator, and what executeEarlyClosure
 * actually commits) can never disagree.
 *
 * Interest is NEVER prorated by day anywhere in this system — it's a flat
 * monthly charge the instant an installment's month begins, same as the
 * equalised-interest design used everywhere else in this codebase. Grace
 * only ever decides whether/how much PENAL gets added on top of that flat
 * interest — never whether the interest itself is charged:
 *
 *   Tier 0 (day 1..graceDay of the due month):       no penal
 *   Tier 1 (graceDay+1..month end, same due month):   flat one-time fee =
 *                                                      (smPct% × principalDue) ÷ smDivisor
 *   Tier 2 (any day in a later month):                principalDue × (penalRate/100/12) × monthsOverdue —
 *                                                      a whole-month step, flat all month, jumps only on the 1st
 *
 * graceDay is clamped to the due month's actual last day, so a grace value
 * of (say) 31 configured on a loan type doesn't spill into the next month
 * just because the due month only has 28, 29 or 30 days.
 */
export function computeTier(
    principalDue: number,
    isFullyPaid: boolean,
    dueDate: Date,
    asOfDate: Date,
    graceDayOfMonth: number,
    penalRateAnnual: number,
    sameMonthPenalPct: number,
    sameMonthPenalDivisor: number,
    allowSameMonthFee: boolean = true,
): { tier: PenalTier; monthsOverdue: number; penalDue: number } {
    if (isFullyPaid) return { tier: 0, monthsOverdue: 0, penalDue: 0 };

    const dueYear = dueDate.getFullYear();
    const dueMonth0 = dueDate.getMonth();
    const monthsOverdue = Math.max(
        0,
        (asOfDate.getFullYear() - dueYear) * 12 + (asOfDate.getMonth() - dueMonth0)
    );

    if (monthsOverdue > 0) {
        const penalDue = penalRateAnnual > 0
            ? Math.round(principalDue * (penalRateAnnual / 100 / 12) * monthsOverdue * 100) / 100
            : 0;
        return { tier: 2, monthsOverdue, penalDue };
    }

    const cutoff = Math.min(graceDayOfMonth, daysInMonth(dueYear, dueMonth0));
    if (asOfDate.getDate() <= cutoff) {
        return { tier: 0, monthsOverdue: 0, penalDue: 0 };
    }
    // Demand-master (payroll) money posted after the grace day but still inside the due month pays no
    // same-month fee. Only the monthly penalty (Tier 2, a later month) can apply to it.
    if (!allowSameMonthFee) {
        return { tier: 0, monthsOverdue: 0, penalDue: 0 };
    }

    const penalDue = sameMonthPenalPct > 0 && sameMonthPenalDivisor > 0
        ? Math.round(((sameMonthPenalPct / 100) * principalDue / sameMonthPenalDivisor) * 100) / 100
        : 0;
    return { tier: 1, monthsOverdue: 0, penalDue };
}

interface LoanPenaltyPolicy {
    enabled: boolean;
    annualRate: number;
    activationDate: Date | null;
}

@Injectable()
export class LoanRepaymentService {
    private readonly logger = new Logger('LoanRepaymentService');

    constructor(
        private readonly dataSource: DataSource,
        private readonly loanEligibility: LoanEligibilityService,
        private readonly rdBalanceEvents: RdBalanceEventsService,
    ) {}

    /** ES-556: callbacks run after a repayment commits (a held early closure waiting for this EMI registers one). */
    readonly afterPaymentHooks: Array<(mbno: string, loancaseno: string) => Promise<unknown>> = [];

    // Built from the DataSource (not injected) so scripts that construct this service by hand with
    // three arguments keep working.
    private _flagService?: LoanPaymentFlagService;
    private get flagService(): LoanPaymentFlagService {
        return this._flagService ??= new LoanPaymentFlagService(this.dataSource);
    }

    // Same reason: built on demand so hand-constructed scripts keep working.
    private _rdLienService?: RdLienService;
    private get rdLien(): RdLienService {
        return this._rdLienService ??= new RdLienService(this.dataSource, this.rdBalanceEvents, new RdRulesService(this.dataSource));
    }

    /**
     * Loan Against RD (ELN): free the RD lock once the loan has really ended, in
     * the same transaction as the repayment/closure. Reads the balance as just
     * written, so a partial payment keeps the lock and the payment that clears
     * the loan releases it. A no-op for every other loan type.
     */
    async releaseRdLienIfClosed(
        queryRunner: QueryRunner, loancaseno: string, mbno: any, loantype: string, by: string, reason: string,
    ): Promise<void> {
        if ((loantype || '').toUpperCase() !== 'ELN') return;
        const rows = await queryRunner.query(
            `SELECT balance FROM loan_master WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3`,
            [String(loancaseno), mbno, loantype],
        );
        if (rows[0] && Number(rows[0].balance) <= 0) {
            await this.rdLien.release(String(loancaseno), by, reason, queryRunner);
        }
    }

    /**
     * A penal rate set for THIS loan by the sanctioning officer (loan_master.penal_override, with a reason recorded at
     * sanction). NULL / missing column = no exception, Business Rules apply. loan_master.penalrate is deliberately not
     * used for this: it is a snapshot and holds 0.00 on most migrated loans.
     */
    private penalOverrideColumnReady = false;

    private async getLoanPenalOverride(runner: DataSource | QueryRunner, loancaseno?: string, loantype?: string, mbno?: string | number): Promise<number | null> {
        if (!loancaseno) return null;
        try {
            // Checked first (not caught afterwards): a failed query would abort an open transaction.
            if (!this.penalOverrideColumnReady) {
                const col = await runner.query(
                    `SELECT 1 FROM information_schema.columns WHERE table_name = 'loan_master' AND column_name = 'penal_override' LIMIT 1`);
                if (col.length === 0) return null;      // migration pending: Business Rules apply
                this.penalOverrideColumnReady = true;
            }
            // ES-1001: the loan type narrows the lookup (case numbers are shared by several members' loans)
            const rows = await runner.query(`SELECT penal_override FROM loan_master WHERE loancaseno::text = $1 AND ($2::text = '' OR loantype = $2) AND ($3::text = '' OR mbno::text = $3) LIMIT 1`, [String(loancaseno), String(loantype ?? ''), String(mbno ?? '')]); // ES-935: member narrows it too
            const v = rows[0]?.penal_override;
            if (v === null || v === undefined) return null;
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? n : null;
        } catch (e) {
            this.logger.warn('Could not read loan_master.penal_override, Business Rules apply: ' + (e as Error)?.message);
            return null;   // column not created yet (migration pending): Business Rules apply
        }
    }

    private async getLoanPenaltyPolicy(runner: DataSource | QueryRunner, loantype?: string, loancaseno?: string, mbno?: string | number): Promise<LoanPenaltyPolicy> {
        const penalOverride = await this.getLoanPenalOverride(runner, loancaseno, loantype, mbno);
        const configRows = await runner.query(
            `SELECT key, value FROM system_configs
             WHERE key = ANY($1) AND "isActive" = true`,
            [['RULE_TIERED_LOAN_PENALTY_ENABLED', 'RULE_TIERED_LOAN_PENALTY_ACTIVATION_DATE']],
        );
        const businessRuleRows = await runner.query(
            `SELECT rlnpenalrate, alnpenalrate, elnpenalrate FROM busrules ORDER BY appdate DESC LIMIT 1`,
        );
        const config = new Map<string, string>(configRows.map((row: any) => [row.key, String(row.value)]));
        const enabledValue = config.get('RULE_TIERED_LOAN_PENALTY_ENABLED')?.toLowerCase();
        const enabled = enabledValue === 'true' || enabledValue === '1' || enabledValue === 'y';
        const activationText = config.get('RULE_TIERED_LOAN_PENALTY_ACTIVATION_DATE');
        const activationDate = activationText ? new Date(`${activationText.slice(0, 10)}T00:00:00`) : null;
        // The Tier 2 (monthly) penal rate is set PER LOAN TYPE on Modify Business Rules:
        //   RLN -> busrules.rlnpenalrate (Regular Loan card, RULE_PENAL_RATE)
        //   ALN -> busrules.alnpenalrate (Emergency Loan card, RULE_LOAN_ADD_PENAL_RATE)
        //   ELN -> busrules.elnpenalrate (Loan Against RD card, RULE_LOAN_EMG_PENAL_RATE)
        // Any other type, or a type whose rate was never stored, uses the regular-loan rate. loan_master's
        // penalrate remains a historical origination-time snapshot and is not read here.
        const row = businessRuleRows[0] || {};
        const regularRate = Number(row.rlnpenalrate);
        const typeColumn = ({ RLN: 'rlnpenalrate', ALN: 'alnpenalrate', ELN: 'elnpenalrate' } as Record<string, string>)[(loantype || 'RLN').toUpperCase()];
        const typeRate = typeColumn ? Number(row[typeColumn]) : NaN;
        const parsedRate = Number.isFinite(typeRate) && row[typeColumn as string] !== null ? typeRate : regularRate;
        return {
            enabled,
            annualRate: penalOverride !== null ? penalOverride : (Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 0),
            activationDate: activationDate && !Number.isNaN(activationDate.getTime()) ? activationDate : null,
        };
    }

    /**
     * Builds the month-by-month installment schedule for a loan using the
     * equalised-interest method (constant principal + constant interest),
     * and reconciles it against what's already been recorded in
     * loan_repayment_ledger. By default, only installments whose due month
     * has started on or before `asOfDate` are included, oldest first.
     *
     * This is the single source of truth for "what's actually still owed,
     * per installment" — oldest-first recovery order, the early-closure
     * quote, AND (via includeFuture) early closure's actual execution all
     * share this exact same pooling logic now, so they can never disagree
     * with each other about which installments are paid. (executeEarlyClosure
     * used to keep its own separate, month-bucketed implementation of this —
     * a real structural risk that this unification removes: money paid
     * against a loan is fungible and pooled here regardless of which
     * calendar month a payment happened to be tagged with, so a payment
     * mistagged to the wrong month, or covering more than one installment in
     * a single row, is still credited correctly either way.)
     *
     * @param includeFuture When true, keeps going past the "due" boundary and
     *   returns every remaining installment through noOfInstal — needed by
     *   early closure, which must settle (or at least principal-prepay) every
     *   installment, not just the ones already due. Future rows never carry
     *   interest or penal (isDue: false) — only principal can be prepaid
     *   against them, same rule as before.
     */
    private async getCurrentScheduleVersion(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        loan: any,
        asOfDate: Date,
    ): Promise<LoanScheduleVersion | null> {
        const rows = await runner.query(
            `SELECT effective_date, first_due_month, opening_principal, monthly_principal,
                    installment_count, monthly_installment, annual_rate, delay_months, version_no, source
             FROM loan_schedule_versions
             WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3
               AND effective_date <= $4::date
             ORDER BY effective_date DESC, version_no DESC
             LIMIT 1`,
            [loan.mbno, loan.loantype, loancaseno, asOfDate],
        );
        return rows[0] ?? null;
    }

    /**
     * ES-522: grace day of the month for a loan. Migrated loans carry gracedays 0 (the migration default) although the
     * society's business rule now has a grace period (busrules.{rln,eln,aln}gracedays), so a 0 on the loan falls back to
     * the latest business rule of its loan type; a value on the loan always wins.
     */
    private async getEffectiveGraceDay(runner: DataSource | QueryRunner, loan: any): Promise<number> {
        const own = parseInt(loan.gracedays, 10) || 0;
        if (own > 0) return own;
        try {
            const prefix = penalPrefixForLoanType(loan.loantype); // whitelisted prefix, safe to inline
            const rows = await runner.query(
                `SELECT ${prefix}gracedays AS g FROM busrules ORDER BY appdate DESC, srno DESC NULLS LAST LIMIT 1`,
            );
            return parseInt(rows[0]?.g, 10) || 0;
        } catch (e) {
            this.logger.warn('Could not read the grace days from busrules, using 0 days: ' + (e as Error)?.message);
            return 0;
        }
    }

    /**
     * ES-555: Business Rules switch RULE_LOAN_CLOSURE_GRACE_ENABLED. OFF (default, also when never saved): no grace
     * period in a loan closure. ON: the ES-522 grace-day behaviour.
     */
    /**
     * Business Rules switch RULE_LOAN_NEXT_MONTH_ALLOW_NR (Loan early closure protection card). ON (default, also when
     * never saved): it may be used when the member has NR; the awaited EMI is the latest due one and every earlier unpaid instalment is still settled as NR.
     */
    private async getNextMonthAllowNr(runner: DataSource | QueryRunner): Promise<boolean> {
        try {
            const rows = await runner.query(
                `SELECT value FROM system_configs WHERE key = 'RULE_LOAN_NEXT_MONTH_ALLOW_NR' AND "isActive" = true LIMIT 1`,
            );
            return !rows.length || ['true', '1', 'yes'].includes(String(rows[0]?.value ?? '').toLowerCase());
        } catch (e) {
            this.logger.warn('Could not read RULE_LOAN_NEXT_MONTH_ALLOW_NR, assuming allowed: ' + (e as Error)?.message);
            return true;
        }
    }

    private nextMonthNrMessage(loancaseno: string, nrCount: number): string {
        return `Close on next month's outstanding is not available for loan ${loancaseno}: the member has NR — ${nrCount} earlier instalment${nrCount === 1 ? ' is' : 's are'} unpaid and already due. `
            + `This option is only for regular payers. Clear the NR first, close the loan normally, or ask an administrator to allow it for members with NR (Modify Business Rules → Loan early closure protection).`;
    }

    private async getClosureGraceEnabled(runner: DataSource | QueryRunner): Promise<boolean> {
        try {
            const rows = await runner.query(
                `SELECT value FROM system_configs WHERE key = 'RULE_LOAN_CLOSURE_GRACE_ENABLED' AND "isActive" = true LIMIT 1`,
            );
            return ['true', '1', 'yes'].includes(String(rows[0]?.value ?? '').toLowerCase());
        } catch (e) {
            this.logger.warn('Could not read RULE_LOAN_CLOSURE_GRACE_ENABLED, assuming off: ' + (e as Error)?.message);
            return false;
        }
    }

    /**
     * ES-522: the unpaid installment due in the closure month, when the closure date is still inside the grace period
     * (day of month <= grace day). Undefined when grace is 0, the month's installment is paid, or grace has passed.
     */
    private currentMonthInGrace(installments: InstallmentStatus[], asOf: Date, graceDay: number, graceEnabled: boolean = true): InstallmentStatus | undefined {
        // ES-555: with the closure grace period switched OFF (the default) the closure month's unpaid installment is ALWAYS
        // settled as part of the closure (no penalty, no separate flat interest, averaged with the future ones),
        // whatever the day of the month. Only the day cut-off below is the old grace-period behaviour.
        if (graceEnabled) {
            if (!(graceDay > 0)) return undefined;
            const cutoff = Math.min(graceDay, daysInMonth(asOf.getFullYear(), asOf.getMonth()));
            if (asOf.getDate() > cutoff) return undefined;
        }
        return installments.find(i => i.isDue && !i.isFullyPaid
            && i.dueDate.getFullYear() === asOf.getFullYear() && i.dueDate.getMonth() === asOf.getMonth());
    }

    /**
     * ES-522: separate record of the delayed predecessor-payroll money handed back to the member. Principal and
     * interest are kept in separate columns (principal_amount / interest_amount); amount is their total.
     */
    private async ensurePayrollLagRefundTable(runner: DataSource | QueryRunner): Promise<void> {
        await runner.query(`CREATE TABLE IF NOT EXISTS loan_payroll_lag_refunds (
            id SERIAL PRIMARY KEY,
            mbno NUMERIC NOT NULL,
            loantype VARCHAR(10) NOT NULL,
            loancaseno VARCHAR(30) NOT NULL,
            amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
            principal_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
            interest_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
            refunded_on DATE NOT NULL,
            voucher_no VARCHAR(40),
            narration VARCHAR(300),
            kind VARCHAR(30) NOT NULL DEFAULT 'REFUNDED',
            recorded_by VARCHAR(80),
            created_at TIMESTAMP NOT NULL DEFAULT now()
        )`);
        await runner.query(`ALTER TABLE loan_payroll_lag_refunds ADD COLUMN IF NOT EXISTS principal_amount NUMERIC(14,2) NOT NULL DEFAULT 0`);
        await runner.query(`ALTER TABLE loan_payroll_lag_refunds ADD COLUMN IF NOT EXISTS interest_amount NUMERIC(14,2) NOT NULL DEFAULT 0`);
    }

    /** Tracked principal already returned to / netted for the member for this loan (rows written before the split count as principal). */
    private async getPayrollLagRefunded(runner: DataSource | QueryRunner, mbno: string, loantype: string, loancaseno: string): Promise<number> {
        const t = await runner.query(`SELECT to_regclass('public.loan_payroll_lag_refunds') AS t`);
        if (!t[0]?.t) return 0;
        const rows = await runner.query(
            `SELECT COALESCE(SUM(CASE WHEN COALESCE(principal_amount,0) = 0 AND COALESCE(interest_amount,0) = 0 THEN amount ELSE COALESCE(principal_amount,0) END), 0) AS total
               FROM loan_payroll_lag_refunds WHERE mbno = $1 AND loantype = $2 AND loancaseno = $3`,
            [mbno, loantype, loancaseno],
        );
        return round2(parseFloat(rows[0]?.total) || 0);
    }

    /** Tracked interest already returned to / netted for the member for this loan. */
    private async getPayrollLagInterestRefunded(runner: DataSource | QueryRunner, mbno: string, loantype: string, loancaseno: string): Promise<number> {
        const t = await runner.query(`SELECT to_regclass('public.loan_payroll_lag_refunds') AS t`);
        if (!t[0]?.t) return 0;
        const cols = await runner.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'loan_payroll_lag_refunds' AND column_name = 'interest_amount'`);
        if (!cols.length) return 0;
        const rows = await runner.query(
            `SELECT COALESCE(SUM(interest_amount), 0) AS total FROM loan_payroll_lag_refunds WHERE mbno = $1 AND loantype = $2 AND loancaseno = $3`,
            [mbno, loantype, loancaseno],
        );
        return round2(parseFloat(rows[0]?.total) || 0);
    }

    /**
     * Interest that the predecessor-payroll deductions carried after this loan's consolidation (old-loan interest of
     * the delayed EMIs). Same rows as the principal offset (is_payroll_lag_credit = true, on or after the effective date).
     */
    private async getPayrollLagInterestOffset(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        loan: any,
        asOfDate: Date,
        version: LoanScheduleVersion | null,
    ): Promise<number> {
        const effectiveDate = version?.effective_date ?? loan.payment_date;
        const rows = await runner.query(
            `SELECT COALESCE(SUM(interest_amount), 0) AS interest_offset
             FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4
               AND payment_date >= $5::date AND is_payroll_lag_credit = true`,
            [loancaseno, loan.mbno, loan.loantype, asOfDate, effectiveDate],
        );
        return round2(parseFloat(rows[0]?.interest_offset) || 0);
    }

    private async recordPayrollLagRefund(
        runner: DataSource | QueryRunner,
        r: { mbno: string; loantype: string; loancaseno: string; principal: number; interest: number; refundedOn: Date; voucherNo: string | null; narration: string; recordedBy: string; kind: string },
    ): Promise<void> {
        await this.ensurePayrollLagRefundTable(runner);
        await runner.query(
            `INSERT INTO loan_payroll_lag_refunds (mbno, loantype, loancaseno, amount, principal_amount, interest_amount, refunded_on, voucher_no, narration, kind, recorded_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [r.mbno, r.loantype, r.loancaseno, round2(r.principal + r.interest), round2(r.principal), round2(r.interest), r.refundedOn, r.voucherNo, r.narration, r.kind, r.recordedBy],
        );
    }

    /** ES-556: same refund row, written inside the caller's own transaction (Past Transaction replay). */
    async recordPayrollLagRefundInTx(runner: QueryRunner, args: {
        mbno: string; loantype: string; loancaseno: string; principal: number; interest: number; refundedOn: Date;
        voucherNo: string | null; narration: string; recordedBy: string; kind: string;
    }): Promise<void> {
        await this.recordPayrollLagRefund(runner, args);
    }

    /**
     * ES-522: records that (part of) the delayed predecessor-payroll principal and/or interest was returned to the
     * member (for example by a payment voucher). Each part cannot exceed what is still owed back.
     */
    async recordPayrollLagRefundForLoan(
        loancaseno: string, mbno: string,
        input: { principal?: number; interest?: number; amount?: number; refundedOn?: string; voucherNo?: string; narration?: string; recordedBy?: string; loantype?: string },
    ): Promise<{ recordedPrincipal: number; recordedInterest: number; principalStillOwedBack: number; interestStillOwedBack: number }> {
        const loanRows = await this.dataSource.query(
            `SELECT mbno, loantype, loan_amt, balance, payment_date FROM loan_master WHERE loancaseno::text = $1 AND mbno = $2 AND ($3::text IS NULL OR loantype = $3::text)
              ORDER BY (balance > 0) DESC, balance DESC, loantype`, [loancaseno, mbno, input.loantype || null],
        );
        assertOneOpenLoanType(loanRows, loancaseno, mbno, input.loantype); // ES-945
        if (!loanRows.length) throw new BadRequestException(`Loan case ${loancaseno} not found for member ${mbno}`);
        const loan = loanRows[0];
        // "amount" is the old principal-only field, kept so existing callers still work
        const principal = round2(Number(input.principal ?? input.amount ?? 0));
        const interest = round2(Number(input.interest ?? 0));
        if (!Number.isFinite(principal) || !Number.isFinite(interest) || principal < 0 || interest < 0 || principal + interest <= 0) {
            throw new BadRequestException('principal and/or interest must be positive numbers');
        }
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        // ES-1013: the "still owed back" check and the insert are one unit; two parallel refunds for the same loan used to
        // both see the same figure and both insert. Serialise per loan case and re-read the owed figure under the lock.
        await queryRunner.startTransaction();
        try {
            await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext('lag_refund_' || $1 || '_' || $2))`, [String(mbno), String(loancaseno)]);
            const version = await this.getCurrentScheduleVersion(queryRunner, loancaseno, loan, new Date());
            await this.ensurePayrollLagRefundTable(queryRunner);
            const principalOwed = round2(
                (await this.getPayrollLagPrincipalOffset(queryRunner, loancaseno, loan, new Date(), version))
                - (await this.getPayrollLagRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno)));
            const interestOwed = round2(
                (await this.getPayrollLagInterestOffset(queryRunner, loancaseno, loan, new Date(), version))
                - (await this.getPayrollLagInterestRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno)));
            if (principal > principalOwed + 0.005) throw new BadRequestException(`Only ₹${principalOwed.toFixed(2)} of delayed payroll principal is still owed back on this loan.`);
            if (interest > interestOwed + 0.005) throw new BadRequestException(`Only ₹${interestOwed.toFixed(2)} of delayed payroll interest is still owed back on this loan.`);
            const d = input.refundedOn ? new Date(input.refundedOn) : new Date();
            await this.recordPayrollLagRefund(queryRunner, {
                mbno: loan.mbno, loantype: loan.loantype, loancaseno, principal, interest, refundedOn: isNaN(d.getTime()) ? new Date() : d,
                voucherNo: input.voucherNo ?? null, narration: input.narration ?? 'Delayed predecessor payroll money returned to member',
                recordedBy: input.recordedBy ?? 'system', kind: 'REFUNDED',
            });
            await queryRunner.commitTransaction();
            return {
                recordedPrincipal: principal, recordedInterest: interest,
                principalStillOwedBack: round2(principalOwed - principal), interestStillOwedBack: round2(interestOwed - interest),
            };
        } catch (e) {
            if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
            throw e;
        } finally {
            await queryRunner.release();
        }
    }

    async listPayrollLagRefunds(loancaseno: string, mbno: string): Promise<any[]> {
        const t = await this.dataSource.query(`SELECT to_regclass('public.loan_payroll_lag_refunds') AS t`);
        if (!t[0]?.t) return [];
        await this.ensurePayrollLagRefundTable(this.dataSource);
        return this.dataSource.query(
            `SELECT id, loantype, amount, principal_amount, interest_amount, to_char(refunded_on,'YYYY-MM-DD') AS refunded_on, voucher_no, narration, kind, recorded_by
               FROM loan_payroll_lag_refunds WHERE mbno = $1 AND loancaseno = $2 ORDER BY id`, [mbno, loancaseno],
        );
    }

    /** ES-1034: lets other posting paths (NR Repayment voucher pass) run the same after-payment hooks. Never throws. */
    async runAfterPaymentHooks(mbno: string, loancaseno: string): Promise<void> {
        for (const hook of this.afterPaymentHooks) {
            try { await hook(String(mbno), String(loancaseno)); } catch { /* the hook logs its own failures */ }
        }
    }

    /** ES-1055: keeps member_balances in step with loan_master.balance when principal is taken off a loan. */
    /**
     * ES-551: a receipt voucher on a loan head is a payment on the loan itself. Pass already lowers the member's loan balance and
     * the ledger; this also lowers the loan (loan_master), writes its repayment row and, when the receipt brings more than was due,
     * the excess record that the loan history and the staff notification read. Runs inside Pass' transaction. The member balance is
     * NOT touched here. Money no loan can take is kept on the excess record as "unapplied".
     */
    async applyReceiptToLoans(qr: QueryRunner, a: {
        voucherNo: string; mbno: string; asOf: Date; postedBy: string; source: 'CASH' | 'DEMAND'; month?: number; year?: number;
        lines: Array<{ code: string; accType?: string | null; amount: number }>;
    }): Promise<Array<{ loancaseno: string; principal: number; interest: number; excess: number }>> {
        const headOf = (t: string) => (String(t).toUpperCase() === 'RLN' ? 'A1002' : 'A1047');
        const loans: any[] = await qr.query(
            `SELECT * FROM loan_master WHERE mbno::text = $1 AND COALESCE(balance, 0)::numeric > 0 ORDER BY payment_date ASC, loancaseno ASC FOR UPDATE`, [String(a.mbno)]);
        const parts = new Map<any, { principal: number; interest: number; unapplied: number }>();
        const add = (loan: any, k: 'principal' | 'interest' | 'unapplied', amt: number) => {
            const cur = parts.get(loan) ?? { principal: 0, interest: 0, unapplied: 0 };
            cur[k] = round2(cur[k] + amt);
            parts.set(loan, cur);
        };
        for (const line of a.lines) {
            const code = String(line.code || '').trim().toUpperCase();
            if (!['A1002', 'A1047'].includes(code)) continue;
            const type = String(line.accType || '').trim().toUpperCase();
            let mine = loans.filter(l => headOf(l.loantype) === code);
            if (mine.some(l => String(l.loantype).toUpperCase() === type)) mine = mine.filter(l => String(l.loantype).toUpperCase() === type);
            let left = round2(line.amount);
            for (const loan of mine) {
                if (left <= 0) break;
                const take = round2(Math.min(left, (parseFloat(loan.balance) || 0) - (parts.get(loan)?.principal ?? 0)));
                if (take <= 0) continue;
                add(loan, 'principal', take);
                left = round2(left - take);
            }
            if (left > 0 && mine.length > 0) add(mine[mine.length - 1], 'unapplied', left);
            if (left > 0 && mine.length === 0) this.logger.warn(`Receipt ${a.voucherNo}: member ${a.mbno} has no active loan on ${code}; ₹${left} moved only the member balance`);
        }
        // interest goes to the loan type of its head (I1013 regular, I1014 emergency); I1002 to whichever loan the receipt pays
        for (const line of a.lines) {
            const code = String(line.code || '').trim().toUpperCase();
            if (!ALL_LOAN_INTEREST_HEADS.includes(code)) continue;
            const own = loans.filter(l => interestHeadForLoanType(l.loantype) === code);
            const loan = own.find(l => parts.has(l)) ?? own[0] ?? (code === LOAN_INTEREST_PARENT_HEAD ? [...parts.keys()][0] ?? loans[0] : undefined);
            if (loan) add(loan, 'interest', line.amount);
        }

        const done: Array<{ loancaseno: string; principal: number; interest: number; excess: number }> = [];
        const isDemand = a.source === 'DEMAND' && !!a.month && !!a.year;
        for (const [loan, p] of parts) {
            const caseNo = String(loan.loancaseno);
            const dues = (await this.getInstallmentStatus(qr, caseNo, loan, a.asOf, false, false)).filter(i => !i.isFullyPaid);
            const due = round2(dues.reduce((s, i) => s + i.principalDue + i.interestDue + i.penalDue, 0));
            if (p.principal > 0 || p.interest > 0) {
                await qr.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by, payment_source)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,$10,$11,$12,$13)`,
                    [loan.mbno, caseNo, loan.loantype, a.asOf, isDemand ? a.month : a.asOf.getMonth() + 1, isDemand ? a.year : a.asOf.getFullYear(),
                        round2(p.principal + p.interest), p.principal, p.interest, a.voucherNo, `${RECEIPT_VOUCHER_NARRATION} ${a.voucherNo}`,
                        a.postedBy, isDemand ? 'DEMAND' : 'CASH']);
            }
            if (p.principal > 0) {
                await qr.query(
                    `UPDATE loan_master SET balance = GREATEST(0, COALESCE(balance, 0) - $1) WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                    [p.principal, caseNo, loan.mbno, loan.loantype]);
                await this.releaseRdLienIfClosed(qr, caseNo, loan.mbno, loan.loantype, a.postedBy, `LOAN FULLY REPAID ${a.voucherNo}`);
            }
            const received = round2(p.principal + p.interest + p.unapplied);
            const excess = round2(Math.max(0, received - due));
            if (excess > 0.004) {
                const cleared = new Set(dues.map(i => i.installmentNo));
                const ahead = (await this.getInstallmentStatus(qr, caseNo, loan, a.asOf, true, false))
                    .filter(i => !i.isDue && !cleared.has(i.installmentNo) && i.principalPaid > 0).map(i => i.installmentNo);
                await this.insertExcessEvent(qr, {
                    mbno: String(loan.mbno), loancaseno: caseNo, loantype: loan.loantype, paymentDate: a.asOf, receiptNo: a.voucherNo, source: a.source,
                    received, dueCleared: round2(received - excess), excess, applied: round2(Math.max(0, excess - p.unapplied)), unapplied: p.unapplied,
                    installments: ahead, narration: `${RECEIPT_VOUCHER_NARRATION} ${a.voucherNo}`, postedBy: a.postedBy,
                });
            }
            done.push({ loancaseno: caseNo, principal: p.principal, interest: p.interest, excess });
        }
        return done;
    }

    /** ES-551: takes back what applyReceiptToLoans did for a voucher (a voucher passed before that existed has no rows: nothing to do). */
    async undoReceiptOnLoans(qr: QueryRunner, voucherNo: string): Promise<void> {
        const rows = await qr.query(
            `SELECT id, mbno, loancaseno::text AS loancaseno, loantype, principal_amount::float AS principal FROM loan_repayment_ledger
              WHERE receipt_no = $1 AND narration = $2`, [voucherNo, `${RECEIPT_VOUCHER_NARRATION} ${voucherNo}`]);
        for (const r of rows) await this.giveBackLoanPrincipal(qr, voucherNo, r);
        if (rows.length > 0) await qr.query(`DELETE FROM loan_repayment_ledger WHERE id = ANY($1::int[])`, [rows.map((r: any) => Number(r.id))]);
        const has = await qr.query(`SELECT to_regclass('loan_excess_payment') IS NOT NULL AS ok`);
        if (has?.[0]?.ok) await qr.query(`DELETE FROM loan_excess_payment WHERE receipt_no = $1 AND narration = $2`, [voucherNo, `${RECEIPT_VOUCHER_NARRATION} ${voucherNo}`]);
    }

    /** Puts the principal of a reversed payment back on the loan, and locks the RD of a Loan Against RD again if this payment had freed it. */
    async giveBackLoanPrincipal(qr: QueryRunner, voucherNo: string, r: { mbno: any; loancaseno: string; loantype: string; principal: number }): Promise<void> {
        const loan = (await qr.query(
            `SELECT balance::float AS balance, loan_amt::float AS loan_amt, consolidated_into_loancaseno::text AS absorbed FROM loan_master
              WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3 FOR UPDATE`, [r.loancaseno, r.mbno, r.loantype]))[0];
        if (!loan) throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: loan ${r.loancaseno} no longer exists.`);
        if (loan.absorbed) throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: loan ${r.loancaseno} has since been closed into loan ${loan.absorbed}.`);
        const closed = await qr.query(
            `SELECT voucher_no FROM loan_early_closure_holds WHERE loancaseno::text = $1 AND mbno::text = $2 AND loantype = $3 AND status IN ('POSTED', 'PASSED') LIMIT 1`,
            [r.loancaseno, String(r.mbno), r.loantype]);
        if (closed.length > 0) throw new BadRequestException(`Voucher ${voucherNo} cannot be reversed: loan ${r.loancaseno} has since been closed by early closure ${closed[0].voucher_no}.`);
        await qr.query(
            `UPDATE loan_master SET balance = COALESCE(balance, 0) + $1 WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
            [r.principal, r.loancaseno, r.mbno, r.loantype]);
        if (String(r.loantype).toUpperCase() === 'ELN') {
            await qr.query(
                `UPDATE rd_lien SET status = 'ACTIVE', released_at = NULL, released_by = NULL, release_reason = NULL
                  WHERE loancaseno = $1 AND mbno = $2 AND status = 'RELEASED' AND release_reason = $3`,
                [r.loancaseno, r.mbno, `LOAN FULLY REPAID ${voucherNo}`]);
        }
    }

    private async reduceMemberLoanBalance(runner: QueryRunner, loantype: string, mbno: string, amount: number): Promise<void> {
        if (!(amount > 0)) return;
        const t = String(loantype || '').toUpperCase();
        const isEmergency = ['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes(t) || t.includes('EMERGENCY');
        const col = isEmergency ? 'emergency_loan_balance' : 'regularloan';
        await runner.query(`UPDATE member_balances SET ${col} = GREATEST(0, COALESCE(${col}, 0) - $1) WHERE mbno = $2`, [amount, mbno]);
    }

    private firstDueMonthStart(version: LoanScheduleVersion): Date {
        const dueMonth = new Date(version.first_due_month);
        return new Date(dueMonth.getFullYear(), dueMonth.getMonth(), 1);
    }

    private async getVersionPrincipalPaid(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        mbno: string,
        loantype: string,
        asOfDate: Date,
        version: LoanScheduleVersion,
    ): Promise<number> {
        const rows = await runner.query(
            `SELECT COALESCE(SUM(principal_amount), 0) AS paid
             FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4
             AND payment_date >= $5 AND is_payroll_lag_credit = false`,
            [loancaseno, mbno, loantype, asOfDate, version.effective_date],
        );
        return round2(parseFloat(rows[0]?.paid) || 0);
    }

    /**
     * Principal in a BSP payroll-lag row belongs to the predecessor EMI, so
     * it cannot settle/count a successor installment. If it was collected
     * after the current agreement became effective, however, it is money
     * already recovered against the consolidated exposure and must reduce
     * the successor's closure principal exactly once. Earlier lag rows are
     * already reflected in the new agreement's opening-principal snapshot.
     */
    private async getPayrollLagPrincipalOffset(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        loan: any,
        asOfDate: Date,
        version: LoanScheduleVersion | null,
    ): Promise<number> {
        const effectiveDate = version?.effective_date ?? loan.payment_date;
        const rows = await runner.query(
            `SELECT COALESCE(SUM(principal_amount), 0) AS principal_offset
             FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4
               AND payment_date >= $5::date AND is_payroll_lag_credit = true`,
            [loancaseno, loan.mbno, loan.loantype, asOfDate, effectiveDate],
        );
        return round2(parseFloat(rows[0]?.principal_offset) || 0);
    }

    private async getInstallmentStatus(
        queryRunner: QueryRunner,
        loancaseno: string,
        loan: any,
        asOfDate: Date = new Date(),
        includeFuture: boolean = false,
        sameMonthFeeApplies: boolean = false,
    ): Promise<InstallmentStatus[]> {
        const scheduleVersion = await this.getCurrentScheduleVersion(queryRunner, loancaseno, loan, asOfDate);
        const loanAmt = scheduleVersion ? parseFloat(String(scheduleVersion.opening_principal)) : (parseFloat(loan.loan_amt) || 0);
        const noOfInstal = scheduleVersion ? parseInt(String(scheduleVersion.installment_count), 10) : (parseInt(loan.no_of_instal, 10) || 0);
        const instalAmt = scheduleVersion ? parseFloat(String(scheduleVersion.monthly_installment)) : (parseFloat(loan.instal_amt) || 0);
        const penaltyPolicy = await this.getLoanPenaltyPolicy(queryRunner, loan.loantype, loancaseno, loan.mbno);
        const penalRateAnnual = penaltyPolicy.annualRate;
        const graceDayOfMonth = await this.getEffectiveGraceDay(queryRunner, loan);
        const sameMonthPenalPct = parseFloat(loan.smpenalpct) || 0;
        const sameMonthPenalDivisor = parseFloat(loan.smpenaldiv) || 0;
        const disbursementDate = scheduleVersion ? new Date(scheduleVersion.effective_date) : new Date(loan.payment_date);
        // Slot delay months, frozen onto this loan at disbursement (see
        // pass-transaction.service.ts) — NULL on any loan disbursed before
        // this column existed, treated as 0 (no schedule shift), preserving
        // this system's original behavior for those older loans.
        const delayMonths = scheduleVersion ? parseInt(String(scheduleVersion.delay_months), 10) : (parseInt(loan.delay_months, 10) || 0);

        if (noOfInstal <= 0 || isNaN(disbursementDate.getTime())) return [];

        let monthlyPrincipal = scheduleVersion
            ? parseFloat(String(scheduleVersion.monthly_principal))
            : loanAmt / noOfInstal;
        // A loan's interest is always the reducing-balance schedule interest.
        // Migrated loans may have no reconstructed schedule; those fall back
        // to the legacy installment split (which is zero for principal-only
        // migrated loans).
        const totalInterest = Math.max(0, instalAmt * noOfInstal - loanAmt);
        let fallbackMonthlyInterest = scheduleVersion
            ? Math.max(0, instalAmt - monthlyPrincipal)
            : totalInterest / noOfInstal;
        const rbInterestRows = await queryRunner.query(
            `SELECT installment_no, rb_interest FROM loan_rb_schedule
             WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3`,
            [loan.mbno, loan.loantype, loancaseno],
        );
        const rbInterestByInstallment = new Map<number, number>(
            rbInterestRows.map((r: any) => [
                Number(r.installment_no), Math.round((parseFloat(r.rb_interest) || 0) * 100) / 100,
            ]),
        );

        // Principal and interest are matched as cumulative pools drawn down in
        // installment order, not bucketed by the calendar month a payment
        // happened to land in. Money paid against a loan is fungible: a
        // prepayment tagged with the same month as a scheduled installment used
        // to over-credit that installment while leaving a later one showing a
        // balance the member had in fact already cleared.
        // Only money actually received on or before asOfDate counts. Without
        // this the pools would include later payments, so asking what a member
        // owed at some past date would answer using rupees they had not yet
        // paid — every historical arrear silently reading as settled.
        // is_payroll_lag_credit rows are deliberately excluded here — see
        // AddPayrollLagCredit1758900000000's doc comment. That money never
        // applied against any installment of THIS loan (it's the closed-out
        // predecessor's last EMI, still working through BSP's payroll
        // pipeline), so it must never enter the pool that decides which
        // installments are paid.
        // mbno-scoped alongside loancaseno — loancaseno collides across
        // members in this schema (see calculateEarlyClosure's comment), so
        // without this an unrelated member's ledger rows sharing the same
        // case number would leak into this loan's principal/interest pools.
        const totalsRow = await queryRunner.query(
            `SELECT COALESCE(SUM(principal_amount), 0) as principal_paid,
                    COALESCE(SUM(interest_amount), 0) as interest_paid
             FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4 AND is_payroll_lag_credit = false
               AND ($5::date IS NULL OR payment_date >= $5)`,
            [loancaseno, loan.mbno, loan.loantype, asOfDate, scheduleVersion ? this.firstDueMonthStart(scheduleVersion) : null]
        );
        let principalPool = parseFloat(totalsRow[0]?.principal_paid) || 0;
        let interestPool = parseFloat(totalsRow[0]?.interest_paid) || 0;
        // Demand-master money is bucketed by its own demand month (payment_month / payment_year) instead of
        // being pooled onto the oldest unpaid EMI.
        const demandRows = await queryRunner.query(
            `SELECT payment_year AS y, payment_month AS m, COALESCE(SUM(principal_amount), 0) AS p, COALESCE(SUM(interest_amount), 0) AS i
             FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4 AND is_payroll_lag_credit = false
               AND payment_source = 'DEMAND' AND ($5::date IS NULL OR payment_date >= $5)
             GROUP BY 1, 2`,
            [loancaseno, loan.mbno, loan.loantype, asOfDate, scheduleVersion ? this.firstDueMonthStart(scheduleVersion) : null],
        );

        // Legacy separate-interest loans post a fixed whole-rupee principal
        // EMI (₹8,333 for ₹5,00,000/60), rather than the fractional result of
        // loan_amt/no_of_instal. Use the dominant observed principal amount
        // for migrated histories so the schedule does not invent a residual
        // ₹18.33 on the penultimate installment.
        if (!scheduleVersion && loan.loan_payment_model === 'SEPARATE_INTEREST') {
            const observed = await queryRunner.query(
                `SELECT principal_amount, COUNT(*)::int AS frequency
                 FROM loan_repayment_ledger
                 WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3
                   AND payment_date <= $4 AND is_payroll_lag_credit = false
                   AND principal_amount > 0
                 GROUP BY principal_amount
                 ORDER BY frequency DESC, principal_amount DESC LIMIT 1`,
                [loancaseno, loan.mbno, loan.loantype, asOfDate],
            );
            const observedPrincipal = parseFloat(observed[0]?.principal_amount);
            if (Number.isFinite(observedPrincipal) && observedPrincipal > 0) {
                monthlyPrincipal = observedPrincipal;
                fallbackMonthlyInterest = Math.max(0, instalAmt - monthlyPrincipal);
            }
        }

        // One penalty per installment, ever — this society's policy is that
        // Tier 1 and Tier 2 are mutually exclusive outcomes for a given
        // installment, decided by whenever it actually gets paid, never both
        // charged on the same installment. computeTier() itself already
        // guarantees that for an installment evaluated for the first time
        // (it checks "later month" before "same month", so a fresh
        // installment can only ever land on one tier). But recovery order is
        // penal → interest → principal (see recordLoanRepayment below), so a
        // flat-EMI payment that included a Tier 1/2 fee always leaves that
        // same installment's principal a few rupees short — and without this
        // guard, that leftover crumb would be seen as a brand-new "principal,
        // now overdue" case next month and earn a second, smaller penalty of
        // its own, even though this exact installment was already penalized
        // once. Once any penalty has actually been recorded against a due
        // month, no further penalty is ever computed for that same due
        // month's remaining principal, no matter how long it's still short.
        const penalizedMonthsRows = await queryRunner.query(
            `SELECT payment_month, payment_year, SUM(penal_amount)::float8 AS penal_paid FROM loan_repayment_ledger
             WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4 AND penal_amount > 0
             GROUP BY payment_month, payment_year`,
            [loancaseno, loan.mbno, loan.loantype, asOfDate],
        );
        // ES-827: how much of each month's penalty has been PAID, not just whether any was. A part payment used to make
        // the whole penalty vanish (any penal row at all zeroed it); now only the paid part is taken off.
        const alreadyPenalizedMonths = new Map<string, number>(
            penalizedMonthsRows.map((r: any) => [`${r.payment_month}-${r.payment_year}`, Number(r.penal_paid) || 0] as [string, number]),
        );

        // Recovery order is penal → interest → principal, so principal is always
        // the last rupee collected. Full principal recovery therefore means
        // everything ever charged has been settled — whether the loan ran its
        // full term or was closed early with the unearned interest waived.
        // Without this, an early-closed loan keeps reporting that waived future
        // interest as outstanding, and a normally-completed one reports a few
        // paise of per-installment rounding as still owed. Both read to the
        // member as money due on an account they have already cleared.
        const SETTLEMENT_TOLERANCE = 1; // rupee — absorbs per-installment rounding
        // Predecessor payroll principal collected after this agreement began already reduced the closure
        // principal (see getPayrollLagPrincipalOffset); it must also count here, or a loan whose principal is fully
        // recovered through normal EMIs + that offset keeps its last instalments "overdue" and earns NR interest and
        // penalty on principal that no longer exists (610016033 / case 11742).
        const lagPrincipalOffset = await this.getPayrollLagPrincipalOffset(queryRunner, loancaseno, loan, asOfDate, scheduleVersion);
        const isSettled = loanAmt > 0 && principalPool + lagPrincipalOffset >= loanAmt - SETTLEMENT_TOLERANCE;

        // Fungible from here on: some loans' ledger rows split a payment
        // between principal_amount/interest_amount differently than this
        // formula's own monthlyPrincipal/monthlyInterest (e.g. a rounder
        // historical principal figure, or a lump-sum prepayment recorded
        // 100% as principal) — but the TOTAL cash paid per installment still
        // equals instalAmt exactly. Walking principalPool and interestPool
        // as two independently-capped pools treated that relabeling as a
        // real shortfall on whichever leg came up short, even though
        // nothing is actually owed. Pooling them into one fungible balance
        // and spending it against instalAmt (principal share first, then
        // interest) as a single unit means only a genuine shortfall in the
        // combined total — never a pure split/labeling difference — shows
        // up as still owed below.
        // Separate-interest loans use principal cash to advance principal
        // installments. Their separately posted I1002-style interest must not
        // prepay future principal slots.
        // Reducing balance is the only supported method. Principal and
        // interest remain separate pools so interest cannot prepay principal.
        const dueDateFor = (n: number): Date => {
            // New schedule versions freeze the first EMI month at disbursement and continue from that saved
            // month; legacy loans without a version keep the older date formula.
            const d = scheduleVersion
                ? installmentDueMonth(this.firstDueMonthStart(scheduleVersion), n)
                : new Date(disbursementDate);
            if (!scheduleVersion) d.setMonth(d.getMonth() + n + delayMonths);
            // Due date and grace period are the same concept here: the due date's DAY is the configured grace
            // day (clamped to the month's real length, never below 1); only the month follows the schedule.
            d.setDate(Math.max(1, Math.min(graceDayOfMonth, daysInMonth(d.getFullYear(), d.getMonth()))));
            return d;
        };
        const scheduledPrincipalFor = (n: number): number => scheduleVersion && n === noOfInstal
            ? round2(loanAmt - monthlyPrincipal * (noOfInstal - 1))
            : monthlyPrincipal;
        // Loans with a frozen schedule version bill the constant average monthly interest (RB interest + slot
        // delay interest, spread over n and rounded once at disbursement) — the same figure stored as
        // intt_amount. The RB schedule stays the "economic truth" for early closure only. Legacy loans without
        // a schedule version keep the per-installment RB interest.
        const monthlyInterestFor = (n: number): number => scheduleVersion
            ? fallbackMonthlyInterest
            : (rbInterestByInstallment.get(n) ?? fallbackMonthlyInterest);

        // Demand-master money pays ITS OWN month's instalment only (capped at that instalment); anything above
        // it, or for a month outside the schedule, joins the cash pool and is spent oldest-first like cash.
        const demandMonthKey = (y: number, m: number) => `${y}-${m}`;
        const demandByMonth = new Map<string, { p: number; i: number }>();
        let demandTotalP = 0;
        let demandTotalI = 0;
        for (const r of demandRows) {
            const p = parseFloat(r.p) || 0;
            const i = parseFloat(r.i) || 0;
            demandByMonth.set(demandMonthKey(Number(r.y), Number(r.m)), { p, i });
            demandTotalP += p;
            demandTotalI += i;
        }
        const demandAppliedP: number[] = [];
        const demandAppliedI: number[] = [];
        let excessP = 0;
        let excessI = 0;
        if (demandByMonth.size > 0) {
            const usedMonths = new Set<string>();
            for (let n = 1; n <= noOfInstal; n++) {
                const due = dueDateFor(n);
                const key = demandMonthKey(due.getFullYear(), due.getMonth() + 1);
                const dm = demandByMonth.get(key);
                if (!dm || usedMonths.has(key)) continue;
                usedMonths.add(key);
                const usedP = Math.min(scheduledPrincipalFor(n), dm.p);
                const usedI = Math.min(monthlyInterestFor(n), dm.i);
                demandAppliedP[n] = usedP;
                demandAppliedI[n] = usedI;
                excessP += dm.p - usedP;
                excessI += dm.i - usedI;
            }
            for (const [key, dm] of demandByMonth) {
                if (!usedMonths.has(key)) { excessP += dm.p; excessI += dm.i; }
            }
        }
        let principalRemaining = Math.max(0, principalPool - demandTotalP) + excessP;
        let interestRemaining = Math.max(0, interestPool - demandTotalI) + excessI;

        const asOfYear = asOfDate.getFullYear();
        const asOfMonth0 = asOfDate.getMonth();
        const result: InstallmentStatus[] = [];

        for (let n = 1; n <= noOfInstal; n++) {
            const dueDate = dueDateFor(n);

            // Month-granular "has this installment's month started" check —
            // a deliberate business rule, not a day-count. Interest in this
            // system is a flat monthly charge, never day-prorated, so an
            // installment becomes due for the whole of its month starting
            // day 1, regardless of the exact disbursement-anniversary day the
            // schedule happens to assign it. (This supersedes an exact-date
            // check made earlier in this same session for a different,
            // narrower problem — that fix predates this business rule.)
            const monthsAhead = (dueDate.getFullYear() - asOfYear) * 12 + (dueDate.getMonth() - asOfMonth0);
            const isDue = monthsAhead <= 0;

            // A not-yet-due installment can still be fully prepaid — EMIs in
            // this system routinely land 1-2 months ahead of their formula
            // due date. If the payment pool already covers this
            // installment's full principal AND interest, it must still be
            // counted here — otherwise this loop's own installment count
            // (k, used for futureInstallmentCount below) undercounts
            // relative to outstandingPrincipal (computed independently from
            // the ledger sum), and the two desync by exactly one
            // installment's principal per installment paid ahead of
            // schedule. That desync corrupts computeApClosureInterest's
            // average-principal math: firstOpening (from outstandingPrincipal)
            // and the future installment count stop describing
            // the same remaining schedule.
            // Tolerance scales with n, not a fixed SETTLEMENT_TOLERANCE:
            // real payments are stored rounded to the rupee's cent, while
            // monthlyPrincipal is recomputed fresh from loanAmt/noOfInstal
            // every time — for some loans that's a genuine fixed
            // per-installment gap of several paise, not just floating-point
            // noise, and it compounds with every consecutive prepaid
            // installment consumed below. Scaling by n keeps the check tight
            // early (when a real principal shortfall should still be caught)
            // while growing exactly as fast as the cumulative rounding gap
            // it needs to absorb.
            //
            // Tolerance scales with n — see the fungible-pool comment above
            // for why a flat cent-level tolerance eventually fails for a
            // loan paid far enough ahead of schedule.
            const prepaidTolerance = SETTLEMENT_TOLERANCE * n;
            const scheduledPrincipal = scheduledPrincipalFor(n);
            const monthlyInterest = monthlyInterestFor(n);
            const demandP = demandAppliedP[n] || 0;
            const demandI = demandAppliedI[n] || 0;
            const isPrepaidAhead = !isDue && demandP + principalRemaining >= scheduledPrincipal - prepaidTolerance;

            if (!isDue && !isPrepaidAhead && !includeFuture) break; // due month hasn't started yet, and nothing prepaid to cover it

            // Spend the fungible pool against this installment's full
            // instalAmt as one unit — principal share first (this loan's
            // normal recovery convention), whatever's left toward interest.
            // isSettled/isPrepaidAhead already establish "close enough" via
            // the tolerances above, so the tiny sub-tolerance residue left
            // by rounding is swept to 0 rather than misreading a genuinely
            // settled installment as unpaid.
            // Demand-master money for this instalment's own month goes first; the cash pool tops up whatever is left.
            const poolPrincipal = Math.min(Math.max(0, scheduledPrincipal - demandP), principalRemaining);
            principalRemaining -= poolPrincipal;
            const principalApplied = demandP + poolPrincipal;
            let interestApplied = 0;
            if (isDue || isPrepaidAhead) {
                const poolInterest = Math.min(Math.max(0, monthlyInterest - demandI), interestRemaining);
                interestRemaining -= poolInterest;
                interestApplied = demandI + poolInterest;
            }
            const paid = {
                principal: Math.round(principalApplied * 100) / 100,
                interest: Math.round(interestApplied * 100) / 100,
            };
            const principalDue = isSettled || isPrepaidAhead
                ? 0
                : Math.max(0, Math.round((scheduledPrincipal - principalApplied) * 100) / 100);

            // Interest and penal are never charged on a month that hasn't
            // started yet — a genuinely future (not prepaid) installment can
            // only ever be principal-prepaid, so no interest is drawn from
            // the pool for it (computeTier is never called for it either;
            // asOfDate necessarily precedes its due month, so a tier
            // comparison would be meaningless). A prepaid-ahead installment
            // still draws interest from the pool below, same as a due one,
            // since it's already been established as settled overall — just
            // never gets a tier/penal computed, since that block stays gated
            // on isDue alone.
            let interestDue = 0;
            let tier: PenalTier = 0;
            let monthsOverdue = 0;
            let penalDue = 0;
            if (isDue || isPrepaidAhead) {
                interestDue = isSettled || isPrepaidAhead
                    ? 0
                    : Math.max(0, Math.round((monthlyInterest - interestApplied) * 100) / 100);
            }

            const isFullyPaid = principalDue <= 0 && interestDue <= 0;

            // Penalties count from each instalment's REAL due month (no activation-date anchor): an instalment that is
            // still unpaid is charged the monthly penalty (Tier 2) for every month it is late. The same-month fee
            // (Tier 1) only applies when `sameMonthFeeApplies` is true, i.e. when cash is being taken; demand-master
            // money and closure quotes never carry it.
            if (isDue && penaltyPolicy.enabled) {
                const tierResult = computeTier(
                    principalDue, isFullyPaid, dueDate, asOfDate,
                    graceDayOfMonth, penalRateAnnual, sameMonthPenalPct, sameMonthPenalDivisor, sameMonthFeeApplies,
                );
                tier = tierResult.tier;
                monthsOverdue = tierResult.monthsOverdue;
                // This due month already had a penalty charged against it in an earlier visit — don't charge a
                // second one on whatever principal crumb that earlier penalty's own collection left behind.
                // ES-827: what is still owed of it is the penalty now minus what was paid (never below zero, so the crumb
                // left behind by a fully collected penalty still earns no second one).
                const penalPaid = alreadyPenalizedMonths.get(`${dueDate.getMonth() + 1}-${dueDate.getFullYear()}`) ?? 0;
                penalDue = penalPaid > 0 ? Math.max(0, Math.round((tierResult.penalDue - penalPaid) * 100) / 100) : tierResult.penalDue;
            }

            result.push({
                installmentNo: n,
                dueDate,
                monthlyPrincipal: Math.round(scheduledPrincipal * 100) / 100,
                monthlyInterest: Math.round(monthlyInterest * 100) / 100,
                principalPaid: paid.principal,
                interestPaid: paid.interest,
                principalDue,
                interestDue,
                monthsOverdue,
                tier,
                penalDue,
                isFullyPaid,
                isDue,
            });
        }

        return result;
    }

    /**
     * Records a repayment against a loan, always recovering the oldest unpaid
     * installment first — an operator cannot pay a later month while an
     * earlier one is still outstanding (the loan calculation spec's recovery
     * rule). Cascades through as many installments as the payment covers;
     * any amount left over after every due installment is cleared is applied
     * against future, not-yet-due installments one at a time, each split
     * between principal and interest in the same ratio as the loan's own EMI
     * (see BUG FIX 40 below for why an even split matters, not just a plain
     * principal prepayment).
     */
    /**
     * ES-551: records that a payment brought in more than was due. Runs inside the repayment's transaction but behind a
     * SAVEPOINT, so if the loan_excess_payment table is missing (migration not applied yet) or the insert fails for any
     * reason, only this record is lost — the repayment itself is never affected.
     */
    private async insertExcessEvent(qr: QueryRunner, e: {
        mbno: string; loancaseno: string; loantype: string; paymentDate: Date; receiptNo?: string | null; source: string;
        received: number; dueCleared: number; excess: number; applied: number; unapplied: number;
        installments: number[]; narration?: string | null; postedBy: string;
    }): Promise<number | null> {
        try {
            await qr.query('SAVEPOINT loan_excess_evt');
            const r = await qr.query(
                `INSERT INTO loan_excess_payment
                    (mbno, loancaseno, loantype, payment_date, receipt_no, payment_source, amount_received, due_cleared,
                     excess_amount, applied_amount, unapplied_amount, applied_installments, narration, posted_by)
                 VALUES ($1::numeric, $2::text, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14) RETURNING id`,
                [e.mbno, e.loancaseno, e.loantype, e.paymentDate, e.receiptNo || null, e.source, e.received, e.dueCleared,
                    e.excess, e.applied, e.unapplied, JSON.stringify(e.installments), e.narration || null, e.postedBy],
            );
            await qr.query('RELEASE SAVEPOINT loan_excess_evt');
            return Array.isArray(r) && r[0]?.id !== undefined ? Number(r[0].id) : null;
        } catch (err: any) {
            try { await qr.query('ROLLBACK TO SAVEPOINT loan_excess_evt'); } catch { /* transaction already unusable; the caller's commit will surface it */ }
            this.logger.warn(`could not record the excess-payment event: ${err?.message || err}`);
            return null;
        }
    }

    /** ES-551: excess / advance payments received on one loan, newest first. Returns [] if the table is not there yet. */
    async getExcessPayments(mbno: string, loancaseno: string, loantype?: string): Promise<Array<{
        id: number; paymentDate: string; receiptNo: string | null; source: string; amountReceived: number; dueCleared: number;
        excessAmount: number; appliedAmount: number; unappliedAmount: number; installments: number[]; postedBy: string | null; createdAt: string;
    }>> {
        try {
            const rows = await this.dataSource.query(
                `SELECT id, to_char(payment_date, 'YYYY-MM-DD') AS payment_date, receipt_no, payment_source, amount_received::float AS amount_received,
                        due_cleared::float AS due_cleared, excess_amount::float AS excess_amount, applied_amount::float AS applied_amount,
                        unapplied_amount::float AS unapplied_amount, applied_installments, posted_by, created_at
                   FROM loan_excess_payment
                  WHERE mbno = $1::numeric AND loancaseno = $2::text AND ($3::text IS NULL OR loantype = $3)
                  ORDER BY payment_date DESC, id DESC`,
                [mbno, loancaseno, loantype || null],
            );
            return rows.map((r: any) => ({
                id: Number(r.id), paymentDate: r.payment_date, receiptNo: r.receipt_no, source: r.payment_source,
                amountReceived: r.amount_received, dueCleared: r.due_cleared, excessAmount: r.excess_amount,
                appliedAmount: r.applied_amount, unappliedAmount: r.unapplied_amount,
                installments: Array.isArray(r.applied_installments) ? r.applied_installments : [],
                postedBy: r.posted_by, createdAt: r.created_at,
            }));
        } catch (e) {
            this.logger.warn('Could not read the excess-payment history for case ' + loancaseno + ', returning none: ' + (e as Error)?.message);
            return [];
        }
    }

    async recordLoanRepayment(dto: RepaymentDto): Promise<{
        success: boolean; message: string; flag?: LoanPaymentFlag;
        excess?: { excessAmount: number; appliedAmount: number; unappliedAmount: number; installments: number[] };
    }> {
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // mbno-scoped when the caller supplies it — loancaseno collides
            // across members in this schema (see calculateEarlyClosure's
            // matching comment), so an unscoped lookup can post a real
            // repayment against a different member's loan. loantype-scoped
            // too when the caller supplies it — loancaseno also collides
            // across loan types WITHIN a member (233 real members, a legacy
            // migration artifact); omitted, this is unchanged from before.
            const whereParts = ['loancaseno::text = $1'];
            const params: any[] = [dto.loancaseno];
            if (dto.mbno) { params.push(dto.mbno); whereParts.push(`mbno = $${params.length}`); }
            if (dto.loantype) { params.push(dto.loantype); whereParts.push(`loantype = $${params.length}`); }
            const loanRows = await queryRunner.query(
                `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, penalrate, gracedays, smpenalpct, smpenaldiv,
                        payment_date, delay_months, payroll_lag_watch_until, payroll_lag_old_principal, payroll_lag_old_interest, loan_payment_model, intt_amount
                 FROM loan_master WHERE ${whereParts.join(' AND ')}
                 FOR UPDATE`, // ES-321: locked, so two payments can not both read the same balance
                params
            );
            if (loanRows.length === 0) {
                throw new BadRequestException(`Loan case ${dto.loancaseno} not found in loan_master${dto.mbno ? ` for member ${dto.mbno}` : ''}`);
            }
        const loan = loanRows[0];
        // ES-451: this runs after the loan row is locked (FOR UPDATE above), so two requests with the same receipt number
        // can not both pass: the second one waits, then finds the first one's rows and is refused.
        const receiptText = String(dto.receiptNo ?? '').trim();
        // ES-1026: loan_repayment_ledger.receipt_no is varchar(30); a longer text used to fail late with a 500
        if (receiptText.length > 30) throw new BadRequestException('Receipt number can be at most 30 characters.');
        if (dto.rejectDuplicateReceipt && receiptText) {
            const already = await queryRunner.query(
                `SELECT 1 FROM loan_repayment_ledger WHERE receipt_no = $1 AND loancaseno::text = $2 AND mbno::text = $3 LIMIT 1`,
                [receiptText, String(dto.loancaseno), String(loan.mbno)],
            );
            if (already.length > 0) {
                throw new BadRequestException(`Receipt number ${receiptText} is already recorded for this loan. If this is a new payment, use a different receipt number.`);
            }
        }
        // ES-615: the Day-End working date (or today when Day End > Date settings says so), not the PC clock
        const asOf = dto.asOfDate && !isNaN(dto.asOfDate.getTime())
            ? dto.asOfDate
            : postingDateAsDate((await resolvePostingDate(queryRunner, 'LOAN_REPAYMENT')).date);
        await assertPostingDateOpen(queryRunner, asOf); // ES-458: no repayment on a closed day or in a closed financial year
        const repaymentTotals = await this.getLedgerHistoryTotals(queryRunner, dto.loancaseno, asOf, loan.mbno, loan.loantype);
        const scheduleVersion = await this.getCurrentScheduleVersion(
            queryRunner, dto.loancaseno, loan, asOf,
        );
        // For a consolidated loan, its active schedule opening is the balance
        // at that boundary. Cumulative loan_amt includes predecessor exposure
        // and cannot reconstruct that balance when earlier payroll-lag
        // principal was excluded from the installment ledger. Later lag rows
        // remain separate closure offsets and do not count as current-loan EMI.
        // The stored balance is net of predecessor payroll principal already collected (it is a real credit in the ledger,
        // and the closure quote nets it the same way), so record balance = ledger balance.
        const currentBalance = scheduleVersion
            ? Math.max(0, round2(
                parseFloat(String(scheduleVersion.opening_principal))
                - await this.getVersionPrincipalPaid(
                    queryRunner, dto.loancaseno, loan.mbno, loan.loantype, asOf, scheduleVersion,
                )
                - await this.getPayrollLagPrincipalOffset(queryRunner, dto.loancaseno, loan, asOf, scheduleVersion),
            ))
            : repaymentTotals.totalPayrollLagPrincipal > 0
                ? Math.max(0, round2((parseFloat(loan.loan_amt) || 0) - repaymentTotals.totalPrincipalPaid))
                : (parseFloat(loan.balance || 0));
        // ES-320: parseFloat('12abc') was 12 and NaN slipped past "<= 0"; the amount must be a real number in range
        const paymentGiven = dto.paymentAmount !== undefined && dto.paymentAmount !== null && (dto.paymentAmount as any) !== '';
        const payment = paymentGiven ? Number(dto.paymentAmount) : NaN;
        if (paymentGiven || dto.principalAmount === undefined) {
            if (!Number.isFinite(payment) || payment <= 0) throw new BadRequestException('Payment amount must be a number greater than zero');
            if (payment > 999_999_999.99) throw new BadRequestException('Payment amount is too large');
        }
            // A predecessor payroll-lag credit is an audit receipt, not a
            // repayment against this loan. BSP can deliver it after the
            // current loan's principal has already been settled, so it must
            // still be recordable without reopening/changing the loan balance.
            if (currentBalance <= 0 && dto.isPayrollLagCredit !== true && dto.principalAmount === undefined) {
                throw new BadRequestException(`Loan ${dto.loancaseno} is already fully repaid`);
            }

        // "Check this" flag — only for ordinary payments (not the legacy replay / explicit
        // component rows). Never changes how the money is applied; see loan-payment-flag.service.ts.
        let flag: LoanPaymentFlag | null = null;
        if (dto.principalAmount === undefined && dto.isPayrollLagCredit !== true) {
            flag = await this.flagService.checkPayment(queryRunner, loan, dto.loancaseno, payment, asOf);
        }
        // Shown to the clerk in the response only. Nothing is stored: the Loan Position panel works the same
        // notice out again from the recorded payments whenever it is opened.
        const saveFlag = async (): Promise<LoanPaymentFlag | undefined> => flag ?? undefined;

        // Legacy separate-interest replay: preserve the source system's
        // principal/interest classification exactly. This branch is explicit
        // so ordinary live repayments keep their existing allocation path.
        if (dto.principalAmount !== undefined) {
            const principal = round2(Math.max(0, Number(dto.principalAmount) || 0));
            const interest = round2(Math.max(0, Number(dto.interestAmount) || 0));
            const penal = round2(Math.max(0, Number(dto.penalAmount) || 0));
            const isPayrollLagCredit = dto.isPayrollLagCredit === true;
            const total = round2(principal + interest + penal);
            if (total <= 0) throw new BadRequestException('Explicit repayment components must total more than zero');
            // ES-320: the balance is reduced by the principal, so the principal can not be more than what is outstanding
            // (the excess used to be dropped silently while the ledger row kept the full amount)
            if (!isPayrollLagCredit && principal > round2(currentBalance) + 0.005) {
                throw new BadRequestException(`Principal ${principal} is more than the outstanding balance ${round2(currentBalance)} of loan ${dto.loancaseno}.`);
            }
            await queryRunner.query(
                `INSERT INTO loan_repayment_ledger
                    (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                     principal_amount, interest_amount, penal_amount, months_overdue,
                     receipt_no, narration, posted_by, is_payroll_lag_credit, payment_source)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,$13,$14,$15)`,
                [dto.mbno, dto.loancaseno, loan.loantype, asOf,
                    asOf.getMonth() + 1, asOf.getFullYear(), total,
                    principal, interest, penal, dto.receiptNo || null,
                    dto.narration || 'Legacy separate-interest repayment', dto.username || 'system',
                    isPayrollLagCredit, dto.source === 'DEMAND' ? 'DEMAND' : 'CASH']
            );
            // A predecessor-loan payroll-lag row belongs to the old loan's
            // collection, not this successor loan's principal. Keep the
            // receipt as an explicitly flagged audit row, but do not reduce
            // this loan's balance or installment schedule with it.
            if (isPayrollLagCredit) {
                // Predecessor payroll principal collected on this loan is a real ledger credit: it lowers the stored balance
                // (not the instalment schedule; the closure quote nets it separately and never counts it as an EMI).
                await queryRunner.query(
                    `UPDATE loan_master SET balance = GREATEST(0, COALESCE(balance, 0) - $1) WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                    [principal, dto.loancaseno, dto.mbno, loan.loantype]
                );
                await this.reduceMemberLoanBalance(queryRunner, loan.loantype, dto.mbno, principal); // ES-1055
            } else {
                const newBalance = Math.max(0, round2(currentBalance - principal));
                await queryRunner.query(
                    `UPDATE loan_master SET balance = $1 WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                    [newBalance, dto.loancaseno, dto.mbno, loan.loantype]
                );
            }
            await this.releaseRdLienIfClosed(queryRunner, dto.loancaseno, loan.mbno, loan.loantype, dto.username || 'system', 'LOAN FULLY REPAID');
            await queryRunner.commitTransaction();
            return {
                success: true,
                message: isPayrollLagCredit
                    ? `Recorded payroll-lag credit ₹${total}; excluded from the current-loan balance and installments.`
                    : `Recorded separate principal ₹${principal} and interest ₹${interest}.`,
            };
        }

            // Automatic payroll-lag credit detection — see
            // AddPayrollLagCredit1758900000000 and pass-transaction.service.ts's
            // arming logic. If this loan consolidated an existing loan, BSP's
            // payroll system keeps deducting the OLD EMI for up to
            // payroll_lag_watch_until while it catches up to the new one. A
            // payment landing inside that window, for exactly the old EMI's
            // principal+interest, is that stray deduction — not a real payment
            // against this loan's own schedule. Recorded as its own flagged
            // row and returned immediately, skipping the normal oldest-unpaid
            // loop entirely, so it never pools against this loan's
            // installments. Only the FIRST such match is ever auto-detected
            // (checked via the existing is_payroll_lag_credit flag below) —
            // exactly one extra old-rate cycle is ever expected.
            const watchUntil = loan.payroll_lag_watch_until ? new Date(loan.payroll_lag_watch_until) : null;
            if (watchUntil && !isNaN(watchUntil.getTime()) && asOf <= watchUntil) {
                const oldPrincipal = parseFloat(loan.payroll_lag_old_principal) || 0;
                const oldInterest = parseFloat(loan.payroll_lag_old_interest) || 0;
                const oldTotal = Math.round((oldPrincipal + oldInterest) * 100) / 100;
                if (oldTotal > 0 && Math.abs(payment - oldTotal) < 1) {
                    const alreadyFlagged = await queryRunner.query(
                        `SELECT 1 FROM loan_repayment_ledger WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3 AND is_payroll_lag_credit = true LIMIT 1`,
                        [dto.loancaseno, dto.mbno, loan.loantype]
                    );
                    if (alreadyFlagged.length === 0) {
                        await queryRunner.query(
                            `INSERT INTO loan_repayment_ledger
                                (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                                 principal_amount, interest_amount, penal_amount, months_overdue,
                                 receipt_no, narration, posted_by, is_payroll_lag_credit)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,$10,$11,$12,true)`,
                            [
                                dto.mbno, dto.loancaseno, loan.loantype, asOf,
                                asOf.getMonth() + 1, asOf.getFullYear(), payment,
                                oldPrincipal, oldInterest,
                                dto.receiptNo || null,
                                `Auto-detected payroll-lag credit — old loan's EMI, still in BSP's payroll pipeline, `
                                + `kept as a predecessor-loan receipt; not applied to this loan's principal or schedule`,
                                dto.username || 'system',
                            ]
                        );
                        await queryRunner.query(
                            `UPDATE loan_master SET balance = GREATEST(0, COALESCE(balance, 0) - $1) WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                            [oldPrincipal, dto.loancaseno, dto.mbno, loan.loantype]
                        );
                        await this.reduceMemberLoanBalance(queryRunner, loan.loantype, dto.mbno, oldPrincipal); // ES-1055
                        await this.releaseRdLienIfClosed(queryRunner, dto.loancaseno, loan.mbno, loan.loantype, dto.username || 'system', 'LOAN FULLY REPAID');
                        const savedFlag = await saveFlag();
                        await queryRunner.commitTransaction();
                        return {
                            success: true,
                            ...(savedFlag ? { flag: savedFlag } : {}),
                            message: `Recognized as the old loan's payroll-lag EMI (₹${oldPrincipal.toLocaleString('en-IN')} `
                                + `principal + ₹${oldInterest.toLocaleString('en-IN')} interest) — recorded as an automatic `
                                + `predecessor-loan receipt; excluded from this loan's principal balance and installments.`,
                        };
                    }
                }
            }

            // Cash pays the same-month fee when late in the due month; demand-master money never does.
            const isDemand = dto.source === 'DEMAND';
            const installments = await this.getInstallmentStatus(queryRunner, dto.loancaseno, loan, asOf, false, !isDemand);
            let unpaid = installments.filter(i => !i.isFullyPaid);
            // Demand-master money for a month pays THAT month's instalment first; whatever is left over is spent
            // oldest-first like cash.
            const demandMonth = isDemand ? Number(dto.paymentMonth) || (asOf.getMonth() + 1) : 0;
            const demandYear = isDemand ? Number(dto.paymentYear) || asOf.getFullYear() : 0;
            const isDemandTarget = (i: InstallmentStatus) =>
                isDemand && i.dueDate.getMonth() + 1 === demandMonth && i.dueDate.getFullYear() === demandYear;
            if (isDemand) unpaid = [...unpaid.filter(isDemandTarget), ...unpaid.filter(i => !isDemandTarget(i))];

            let remaining = payment;
            let totalPrincipalApplied = 0;
            let totalInterestApplied = 0;
            let totalPenalApplied = 0;
            const installmentsCovered: number[] = [];

            for (const inst of unpaid) {
                if (remaining <= 0) break;

                const penalPaid = Math.round(Math.min(remaining, inst.penalDue) * 100) / 100;
                remaining -= penalPaid;
                const interestPaid = Math.round(Math.min(remaining, inst.interestDue) * 100) / 100;
                remaining -= interestPaid;
                const principalCap = Math.min(inst.principalDue, currentBalance - totalPrincipalApplied);
                const principalPaid = Math.round(Math.min(remaining, principalCap) * 100) / 100;
                remaining -= principalPaid;

                if (penalPaid <= 0 && interestPaid <= 0 && principalPaid <= 0) continue;

                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue,
                         receipt_no, narration, posted_by, payment_source)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
                    [
                        dto.mbno, dto.loancaseno, loan.loantype, asOf,
                        inst.dueDate.getMonth() + 1, inst.dueDate.getFullYear(),
                        Math.round((principalPaid + interestPaid + penalPaid) * 100) / 100,
                        principalPaid, interestPaid, penalPaid, inst.monthsOverdue,
                        dto.receiptNo || null,
                        dto.narration || `Loan Repayment - Installment #${inst.installmentNo}`,
                        dto.username || 'system',
                        isDemandTarget(inst) ? 'DEMAND' : 'CASH',
                    ]
                );

                await queryRunner.query(
                    `UPDATE demand_master
                     SET balance_for_month = GREATEST(0, balance_for_month - $1)
                     WHERE mbno = $2 AND demand_for_month = $3 AND demand_for_year = $4`,
                    [principalPaid + interestPaid, dto.mbno, inst.dueDate.getMonth() + 1, inst.dueDate.getFullYear()]
                );

                totalPrincipalApplied += principalPaid;
                totalInterestApplied += interestPaid;
                totalPenalApplied += penalPaid;
                installmentsCovered.push(inst.installmentNo);
            }

            // Anything left after every due installment is cleared represents
            // paying ahead of schedule — money against future, not-yet-due
            // installments. Applied one future installment at a time, each
            // slice split between THAT installment's own principal and
            // interest in the same ratio as its EMI (never principal-only).
            //
            // BUG FIX 40: this used to post the entire leftover as pure
            // principal (interest_amount hardcoded to 0). getInstallmentStatus
            // draws principal and interest from two independent pools,
            // consumed per-installment — so a future installment ended up
            // with its principal pool fully drained while its interest pool
            // never received anything. When that installment's month
            // eventually arrived, it showed principalDue: 0 but interestDue
            // still fully outstanding — and since tier/penal is computed off
            // principalDue (already zero), no penal ever accrued on that
            // unpaid interest, no matter how many months overdue it became.
            // Confirmed live: advance-paying 4 EMIs on a fresh Rs.1,00,000/
            // 12-installment loan left Rs.2,833 of interest permanently
            // penalty-exempt across installments #1-4 (8-11 months overdue,
            // all reading penalDue: 0). Splitting each advance rupee by the
            // EMI's own principal:interest ratio keeps both pools draining in
            // lockstep, so an installment only reads "fully paid" once both
            // its principal AND interest are genuinely collected.
            // ES-551: whatever is left here is money above everything that was due. Captured before the advance
            // loop below spends it, so the event can say how much came in extra and how much was actually applied.
            const excessAfterDue = round2(Math.max(0, remaining));
            const advanceInstallments: number[] = [];
            if (remaining > 0.004 && totalPrincipalApplied < currentBalance) {
                const noOfInstal = parseInt(loan.no_of_instal, 10) || 0;
                const loanAmtNum = parseFloat(loan.loan_amt) || 0;
                const instalAmtNum = parseFloat(loan.instal_amt) || 0;
                const monthlyPrincipal = noOfInstal > 0 ? loanAmtNum / noOfInstal : 0;
                const totalInterestAll = Math.max(0, instalAmtNum * noOfInstal - loanAmtNum);
                const monthlyInterest = noOfInstal > 0 ? totalInterestAll / noOfInstal : 0;

                let nextInstallmentNo = installments.length + 1;
                while (remaining > 0.004 && totalPrincipalApplied < currentBalance && nextInstallmentNo <= noOfInstal) {
                    // Principal is still capped at whatever's actually left of
                    // the outstanding balance (e.g. the loan's final
                    // installment may owe less than a full monthlyPrincipal),
                    // so this never drives the balance below zero even when
                    // the payment amount would otherwise cover more.
                    const principalRoom = Math.round((currentBalance - totalPrincipalApplied) * 100) / 100;
                    const principalCap = Math.min(monthlyPrincipal, principalRoom);
                    const emiTotal = principalCap + monthlyInterest;
                    const slice = Math.min(remaining, emiTotal);
                    const principalPortion = emiTotal > 0 ? Math.round(slice * (principalCap / emiTotal) * 100) / 100 : 0;
                    const interestPortion = Math.round((slice - principalPortion) * 100) / 100;
                    if (principalPortion <= 0 && interestPortion <= 0) break;

                    const dueDate = scheduleVersion
                        ? installmentDueMonth(this.firstDueMonthStart(scheduleVersion), nextInstallmentNo)
                        : new Date(loan.payment_date);
                    if (!scheduleVersion) dueDate.setMonth(dueDate.getMonth() + nextInstallmentNo);

                    await queryRunner.query(
                        `INSERT INTO loan_repayment_ledger
                            (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                             principal_amount, interest_amount, penal_amount, months_overdue,
                             receipt_no, narration, posted_by)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, $11, $12)`,
                        [
                            dto.mbno, dto.loancaseno, loan.loantype, asOf,
                            dueDate.getMonth() + 1, dueDate.getFullYear(),
                            Math.round((principalPortion + interestPortion) * 100) / 100,
                            principalPortion, interestPortion,
                            dto.receiptNo || null,
                            dto.narration || `Advance Payment (toward installment #${nextInstallmentNo})`,
                            dto.username || 'system'
                        ]
                    );
                    totalPrincipalApplied += principalPortion;
                    totalInterestApplied += interestPortion;
                    remaining -= (principalPortion + interestPortion);
                    advanceInstallments.push(nextInstallmentNo);
                    nextInstallmentNo++;
                }
            }

            if (totalPrincipalApplied <= 0 && totalInterestApplied <= 0 && totalPenalApplied <= 0) {
                throw new BadRequestException(
                    `No outstanding dues found for loan ${dto.loancaseno} up to the current month — nothing to apply this payment against.`
                );
            }

            // ES-551: record the excess event (never affects the repayment; see insertExcessEvent)
            let excessInfo: { excessAmount: number; appliedAmount: number; unappliedAmount: number; installments: number[] } | undefined;
            if (excessAfterDue > 0.004) {
                const unappliedAmt = round2(Math.max(0, remaining));
                const appliedAmt = round2(Math.max(0, excessAfterDue - unappliedAmt));
                excessInfo = { excessAmount: excessAfterDue, appliedAmount: appliedAmt, unappliedAmount: unappliedAmt, installments: advanceInstallments };
                await this.insertExcessEvent(queryRunner, {
                    mbno: String(dto.mbno), loancaseno: String(dto.loancaseno), loantype: loan.loantype, paymentDate: asOf,
                    receiptNo: dto.receiptNo, source: isDemand ? 'DEMAND' : 'CASH',
                    received: round2(payment), dueCleared: round2(payment - excessAfterDue),
                    excess: excessAfterDue, applied: appliedAmt, unapplied: unappliedAmt,
                    installments: advanceInstallments, narration: dto.narration, postedBy: dto.username || 'system',
                });
            }

            const newBalance = Math.max(0, currentBalance - totalPrincipalApplied);
            // mbno-scoped — same reasoning as executeEarlyClosure's matching
            // balance write: without it, a case-number collision could apply
            // this payment's balance reduction to the wrong member's loan.
            // ALSO loantype-scoped: loancaseno is not unique even within one
            // member (confirmed live on 233 real members — the original bulk
            // legacy migration reused a single sequential counter across RLN
            // and ALN). Without this, an UPDATE matching both rows silently
            // overwrote a same-numbered sibling case's balance with this
            // loan's own computed value on every single repayment — caught
            // only after it had already corrupted 27 members' data during
            // the Phase 2 replay.
            await queryRunner.query(
                `UPDATE loan_master SET balance = $1 WHERE loancaseno::text = $2 AND mbno = $3 AND loantype = $4`,
                [newBalance, dto.loancaseno, dto.mbno, loan.loantype]
            );
            await this.releaseRdLienIfClosed(queryRunner, dto.loancaseno, loan.mbno, loan.loantype, dto.username || 'system', 'LOAN FULLY REPAID');

            // BUG FIX 39 (same defect as pass-transaction.service.ts BUG FIX 37, found separately
            // here since this service never shared that fix): tested only 'ELN', but ALN is the
            // loan type every real loan in this system uses. Confirmed live on real test data —
            // after a ₹2,132 repayment on an ALN loan, member_balances.emergency_loan_balance was
            // still the full disbursed amount (regularloan was decremented instead, floored at 0
            // by GREATEST since it started there) while loan_master.balance had correctly dropped.
            // A member who fully repays an ALN loan would show its full original amount against
            // their emergency-loan eligibility forever, since nothing ever brings it back down.
            const isEmergency = (['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes((loan.loantype || '').toUpperCase())
                || (loan.loantype || '').toUpperCase().includes('EMERGENCY'));
            if (isEmergency) {
                await queryRunner.query(
                    `UPDATE member_balances SET emergency_loan_balance = GREATEST(0, COALESCE(emergency_loan_balance, 0) - $1) WHERE mbno = $2`,
                    [totalPrincipalApplied, dto.mbno]
                );
            } else {
                await queryRunner.query(
                    `UPDATE member_balances SET regularloan = GREATEST(0, COALESCE(regularloan, 0) - $1) WHERE mbno = $2`,
                    [totalPrincipalApplied, dto.mbno]
                );
            }

            const savedFlag = await saveFlag();
            await queryRunner.commitTransaction();
            AuditLogService.record('LOAN_REPAID', String(dto.username || 'system'), `Repayment posted: case ${dto.loancaseno}, receipt ${dto.receiptNo ?? '-'}`, { memberNo: String(dto.mbno), amount: Number(dto.paymentAmount) || undefined });

            // ES-556: a payment has landed on this loan; a closure waiting in Past Transaction for it may now be passed.
            // Runs after the commit and can never fail the payment that triggered it.
            for (const hook of this.afterPaymentHooks) {
                try { await hook(String(dto.mbno), String(dto.loancaseno)); } catch { /* the hook logs its own failures */ }
            }

            const totalApplied = Math.round((totalPrincipalApplied + totalInterestApplied + totalPenalApplied) * 100) / 100;
            const installmentNote = installmentsCovered.length > 0
                ? ` Covered installment(s) #${installmentsCovered.join(', ')}.`
                : '';
            const penalNote = totalPenalApplied > 0 ? ` Includes ₹${totalPenalApplied.toLocaleString('en-IN')} penal interest.` : '';
            const unusedNote = remaining > 0.01 ? ` ₹${remaining.toFixed(2)} was not applied (would overpay the loan).` : '';

            return {
                success: true,
                ...(savedFlag ? { flag: savedFlag } : {}),
                ...(excessInfo ? { excess: excessInfo } : {}),
                message: `Repayment of ₹${totalApplied.toLocaleString('en-IN')} recorded for loan ${dto.loancaseno}.${installmentNote}${penalNote} Remaining balance: ₹${newBalance.toLocaleString('en-IN')}.${unusedNote}`
            };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * ES-558: works out (and posts nothing) how a repayment of `amount` would be applied to the loan's dues right now.
     * Uses the same installment engine as the old direct repayment and Early Closure (getInstallmentStatus), the same
     * current-balance rule and the same penal -> interest -> principal, oldest-first split, but is DUES ONLY: no advance
     * prepayment, and an amount above the dues is refused (that is an early closure).
     * Pass a runner to read inside the caller's transaction (the voucher is raised / passed there); without one it uses
     * its own connection. `lock` takes the loan row FOR UPDATE (only valid with a runner that is in a transaction).
     */
    async buildRepaymentPlan(
        runner: QueryRunner | null,
        a: { mbno: string; loancaseno: string; loantype?: string; amount: number; asOfDate?: Date; receiptNo?: string; narration?: string; lock?: boolean },
    ): Promise<{ plan: RepaymentPlan; flag: LoanPaymentFlag | null }> {
        const qr = runner ?? this.dataSource.createQueryRunner();
        if (!runner) await qr.connect();
        try {
            const whereParts = ['loancaseno::text = $1', 'mbno = $2'];
            const params: any[] = [String(a.loancaseno), String(a.mbno)];
            if (a.loantype) { params.push(a.loantype); whereParts.push(`loantype = $${params.length}`); }
            const loanRows = await qr.query(
                `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, penalrate, gracedays, smpenalpct, smpenaldiv,
                        payment_date, delay_months, loan_payment_model, intt_amount
                 FROM loan_master WHERE ${whereParts.join(' AND ')} ${a.lock ? 'FOR UPDATE' : ''}`,
                params,
            );
            if (loanRows.length === 0) throw new BadRequestException(`Loan case ${a.loancaseno} not found for member ${a.mbno}`);
            if (loanRows.length > 1) throw new BadRequestException(`Loan case ${a.loancaseno} exists under more than one loan type for member ${a.mbno}; the loan type is required.`);
            const loan = loanRows[0];
            // ES-615: dues are quoted on the Day-End working date (or today when Day End > Date settings says so), not on the PC clock
            const asOf = a.asOfDate && !isNaN(a.asOfDate.getTime())
                ? a.asOfDate
                : postingDateAsDate((await resolvePostingDate(qr, 'LOAN_REPAYMENT')).date);

            const amount = Number(a.amount);
            if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Payment amount must be a number greater than zero');
            if (amount > 999_999_999.99) throw new BadRequestException('Payment amount is too large');

            const scheduleVersion = await this.getCurrentScheduleVersion(qr, String(a.loancaseno), loan, asOf);
            const repaymentTotals = await this.getLedgerHistoryTotals(qr, String(a.loancaseno), asOf, loan.mbno, loan.loantype);
            // same current-balance rule as the direct repayment (see recordLoanRepayment)
            const currentBalance = scheduleVersion
                ? Math.max(0, round2(
                    parseFloat(String(scheduleVersion.opening_principal))
                    - await this.getVersionPrincipalPaid(qr, String(a.loancaseno), loan.mbno, loan.loantype, asOf, scheduleVersion)
                    - await this.getPayrollLagPrincipalOffset(qr, String(a.loancaseno), loan, asOf, scheduleVersion),
                ))
                : repaymentTotals.totalPayrollLagPrincipal > 0
                    ? Math.max(0, round2((parseFloat(loan.loan_amt) || 0) - repaymentTotals.totalPrincipalPaid))
                    : (parseFloat(loan.balance || 0));
            if (currentBalance <= 0) throw new BadRequestException(`Loan ${a.loancaseno} is already fully repaid`);

            const installments = await this.getInstallmentStatus(qr, String(a.loancaseno), loan, asOf, false, true);
            const unpaid = installments.filter(i => !i.isFullyPaid);
            const dueTotal = round2(unpaid.reduce((s, i) => s + i.principalDue + i.interestDue + i.penalDue, 0));
            if (unpaid.length === 0 || dueTotal <= 0) {
                throw new BadRequestException(`Nothing is due on loan ${a.loancaseno} right now, so there is nothing to repay. A payment ahead of the schedule is an early closure.`);
            }
            if (amount > dueTotal + 0.005) {
                throw new BadRequestException(
                    `₹${amount.toLocaleString('en-IN')} is more than the ₹${dueTotal.toLocaleString('en-IN')} due on loan ${a.loancaseno}. Loan Repayment collects dues only; for more, use Early Closure.`);
            }

            let remaining = round2(amount);
            let principal = 0, interest = 0, penal = 0;
            const rows: RepaymentPlan['rows'] = [];
            for (const inst of unpaid) {
                if (remaining <= 0) break;
                const penalPaid = round2(Math.min(remaining, inst.penalDue));
                remaining = round2(remaining - penalPaid);
                const interestPaid = round2(Math.min(remaining, inst.interestDue));
                remaining = round2(remaining - interestPaid);
                const principalCap = Math.min(inst.principalDue, currentBalance - principal);
                const principalPaid = round2(Math.min(remaining, Math.max(0, principalCap)));
                remaining = round2(remaining - principalPaid);
                if (penalPaid <= 0 && interestPaid <= 0 && principalPaid <= 0) continue;
                rows.push({
                    installmentNo: inst.installmentNo,
                    month: inst.dueDate.getMonth() + 1, year: inst.dueDate.getFullYear(),
                    amount: round2(principalPaid + interestPaid + penalPaid),
                    principal: principalPaid, interest: interestPaid, penal: penalPaid,
                    monthsOverdue: inst.monthsOverdue, tier: inst.tier,
                    narration: a.narration || `Loan Repayment - Installment #${inst.installmentNo}`,
                });
                principal = round2(principal + principalPaid);
                interest = round2(interest + interestPaid);
                penal = round2(penal + penalPaid);
            }
            if (rows.length === 0) throw new BadRequestException(`The payment could not be applied to any due installment of loan ${a.loancaseno}.`);
            if (remaining > 0.01) {
                throw new BadRequestException(`₹${remaining.toLocaleString('en-IN')} of the payment cannot be applied to the dues of loan ${a.loancaseno}. Reduce the amount.`);
            }

            let flag: LoanPaymentFlag | null = null;
            try { flag = await this.flagService.checkPayment(qr, loan, String(a.loancaseno), amount, asOf); } catch { /* the flag only informs */ }

            const d = asOf;
            const quotedOn = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            return {
                plan: {
                    mbno: String(loan.mbno), loancaseno: String(a.loancaseno), loantype: String(loan.loantype), quotedOn,
                    amount: round2(principal + interest + penal), principal, interest, penal, dueTotal,
                    expectedLoanBalance: round2(parseFloat(loan.balance || 0)),
                    receiptNo: a.receiptNo ? String(a.receiptNo).trim() || null : null, rows,
                },
                flag,
            };
        } finally {
            if (!runner) await qr.release();
        }
    }

    /**
     * How closure figures are rounded — RULE_LOAN_ROUNDING_MODE, the same
     * setting that rounds the constant monthly interest when an EMI is sized
     * (see loan-rb-schedule.util.ts). Read straight from system_configs rather
     * than through SystemConfigService so this service keeps its current
     * dependencies. Defaults to NEAREST (half-up at the rupee), matching the
     * society's manual closure worksheets.
     */
    private async getRoundingMode(runner: DataSource | QueryRunner): Promise<LoanRoundingMode> {
        const rows = await runner.query(
            `SELECT value FROM system_configs WHERE key = 'RULE_LOAN_ROUNDING_MODE' AND "isActive" = true LIMIT 1`,
        );
        const configured = rows[0]?.value;
        return LOAN_ROUNDING_MODES.includes(configured) ? configured : 'NEAREST';
    }

    /**
     * Historical totals actually recorded in loan_repayment_ledger, up to and
     * including asOfDate — the ledger-truth source for both outstanding
     * principal and interest reconciliation, per the user's explicit
     * early-closure spec: never derive outstanding principal from remaining
     * EMI amounts, and never rewrite/recalculate historical payments.
     */
    /**
     * Cross-checks the general ledger (real transaction history, migrated
     * from legacy or posted live) against loan_repayment_ledger before
     * quoting or executing an early closure. getInstallmentStatus and
     * getLedgerHistoryTotals only ever read loan_repayment_ledger — for a
     * migrated member whose Phase 2 repayment replay hasn't reached this
     * loan yet, that table is empty even though real repayments exist, so
     * closure would otherwise silently quote against the full original
     * principal (discovered live on case 17466: ledger showed 34 real
     * receipts, loan_repayment_ledger had zero rows, quote came back
     * ₹2,64,534 against a real ₹45,000 balance). Scoped to
     * trans_date >= this case's own disbursement date so an older,
     * unrelated same-type case for the same member (loancaseno collides
     * across cases in this schema) can't trigger a false positive.
     */
    private async assertLedgerReconciled(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        loan: { mbno: string; loantype: string; payment_date: Date | string },
    ): Promise<void> {
        const LEDGER_RECONCILE_TOLERANCE = 100; // rupees — absorbs payroll-lag netting/rounding

        const [ledgerRow] = await runner.query(
            `SELECT COALESCE(SUM(trans_amt), 0) as total FROM ledger
             WHERE mbno = $1 AND acc_type = $2 AND trans_type = 'CR' AND trans_date >= $3`,
            [loan.mbno, loan.loantype, loan.payment_date],
        );
        const realPaid = parseFloat(ledgerRow?.total ?? '0');
        if (realPaid <= LEDGER_RECONCILE_TOLERANCE) return;

        const [recordedRow] = await runner.query(
            `SELECT COALESCE(SUM(payment_amount), 0) as total FROM loan_repayment_ledger
             WHERE mbno = $1 AND loantype = $2`,
            [loan.mbno, loan.loantype],
        );
        const recordedPaid = parseFloat(recordedRow?.total ?? '0');

        if (realPaid - recordedPaid > LEDGER_RECONCILE_TOLERANCE) {
            throw new BadRequestException(
                `Loan ${loancaseno}: the ledger shows ₹${realPaid.toFixed(2)} already repaid on this account, but only `
                + `₹${recordedPaid.toFixed(2)} is recorded in this system's repayment history. This loan's repayment `
                + `records have not been fully migrated/reconciled yet — early closure cannot be quoted or executed `
                + `until that is resolved. Contact an administrator.`,
            );
        }
    }

    /**
     * Full consolidation lineage for a loan case, both directions — cases it
     * absorbed (walk consolidated_into_loancaseno backwards: any case that
     * points AT this one) and, if this case was itself later closed into
     * another, what it rolled into. Built for the Early Closure screen so an
     * operator can see a loan's full history in one place instead of it
     * being invisible (the field already existed on loan_master — this is
     * the first place that surfaces it to the UI as a real timeline).
     */
    private async getConsolidationHistory(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        mbno: string,
        loantype: string,
    ): Promise<{
        absorbedCases: Array<{ loancaseno: string; loantype: string; originalLoanAmt: number; closedBalance: number; closureDate: string | null }>;
        consolidatedIntoLoancaseno: string | null;
    }> {
        const absorbed = await runner.query(
            `SELECT lm.loancaseno, lm.loantype, lm.loan_amt,
                    COALESCE((SELECT payment_amount FROM loan_repayment_ledger lrl
                              WHERE lrl.loancaseno = lm.loancaseno::text AND lrl.mbno = lm.mbno
                              ORDER BY lrl.payment_date DESC LIMIT 1), 0) as closed_balance,
                    (SELECT payment_date FROM loan_repayment_ledger lrl
                     WHERE lrl.loancaseno = lm.loancaseno::text AND lrl.mbno = lm.mbno
                     ORDER BY lrl.payment_date DESC LIMIT 1) as closure_date
             FROM loan_master lm
             WHERE lm.mbno = $1 AND lm.consolidated_into_loancaseno::text = $2
             ORDER BY lm.payment_date`,
            [mbno, loancaseno],
        );
        const own = await runner.query(
            `SELECT consolidated_into_loancaseno FROM loan_master WHERE mbno = $1 AND loancaseno::text = $2 AND loantype = $3`,
            [mbno, loancaseno, loantype],
        );
        return {
            absorbedCases: absorbed.map((r: any) => ({
                loancaseno: r.loancaseno,
                loantype: r.loantype,
                originalLoanAmt: round2(parseFloat(r.loan_amt) || 0),
                closedBalance: round2(parseFloat(r.closed_balance) || 0),
                closureDate: r.closure_date ? toLocalDateString(new Date(r.closure_date)) : null,
            })),
            consolidatedIntoLoancaseno: own[0]?.consolidated_into_loancaseno ?? null,
        };
    }

    /** Every real repayment recorded against this case — so an operator can
     *  see what actually happened instead of re-deriving it from totals. */
    private async getRepaymentHistory(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        mbno: string,
        loantype: string,
    ): Promise<Array<{ date: string; amount: number; principal: number; interest: number; penal: number; receiptNo: string | null; narration: string | null; isPayrollLagCredit: boolean }>> {
        const rows = await runner.query(
            `SELECT payment_date, payment_amount, principal_amount, interest_amount, penal_amount, receipt_no, narration, is_payroll_lag_credit
             FROM loan_repayment_ledger WHERE mbno = $1 AND loantype = $2 AND loancaseno = $3 ORDER BY payment_date`,
            [mbno, loantype, loancaseno],
        );
        return rows.map((r: any) => ({
            date: toLocalDateString(new Date(r.payment_date)),
            amount: round2(parseFloat(r.payment_amount) || 0),
            principal: round2(parseFloat(r.principal_amount) || 0),
            interest: round2(parseFloat(r.interest_amount) || 0),
            penal: round2(parseFloat(r.penal_amount) || 0),
            receiptNo: r.receipt_no,
            narration: r.narration,
            isPayrollLagCredit: r.is_payroll_lag_credit === true,
        }));
    }

    /** The reducing-balance amortization schedule built at disbursement —
     *  the actual month-by-month plan this loan is running against. */
    private async getRbSchedule(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        mbno: string,
        loantype: string,
    ): Promise<Array<{ installmentNo: number; openingBalance: number; rbInterest: number; principal: number; closingBalance: number }>> {
        const rows = await runner.query(
            `SELECT installment_no, opening_balance, rb_interest, principal, closing_balance
             FROM loan_rb_schedule WHERE mbno = $1 AND loantype = $2 AND loancaseno = $3 ORDER BY installment_no`,
            [mbno, loantype, loancaseno],
        );
        return rows.map((r: any) => ({
            installmentNo: r.installment_no,
            openingBalance: round2(parseFloat(r.opening_balance) || 0),
            rbInterest: round2(parseFloat(r.rb_interest) || 0),
            principal: round2(parseFloat(r.principal) || 0),
            closingBalance: round2(parseFloat(r.closing_balance) || 0),
        }));
    }

    private async getLedgerHistoryTotals(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        asOfDate: Date,
        mbno: string,
        loantype: string,
    ): Promise<{ totalPrincipalPaid: number; totalInterestCollected: number; totalPayrollLagPrincipal: number }> {
        // Payroll-lag rows stay excluded from installment matching. Closure
        // principal separately nets only post-effective-date lag principal
        // once; older lag principal is already included in the version's
        // opening snapshot. `totalPayrollLagPrincipal` is returned for that
        // explicit reconciliation, not folded into installment payments.
        // Both member and loan type are required because case numbers collide
        // across members and across loan types within a member.
        const rows = await runner.query(
            `SELECT COALESCE(SUM(principal_amount) FILTER (WHERE is_payroll_lag_credit = false), 0) as principal_paid,
                          COALESCE(SUM(interest_amount) FILTER (WHERE is_payroll_lag_credit = false), 0) as interest_paid,
                          COALESCE(SUM(principal_amount) FILTER (WHERE is_payroll_lag_credit = true), 0) as payroll_lag_principal
                   FROM loan_repayment_ledger
                   WHERE loancaseno = $1 AND mbno = $2 AND loantype = $3 AND payment_date <= $4`,
            [loancaseno, mbno, loantype, asOfDate]
        );
        return {
            totalPrincipalPaid: Math.round((parseFloat(rows[0]?.principal_paid) || 0) * 100) / 100,
            totalInterestCollected: Math.round((parseFloat(rows[0]?.interest_paid) || 0) * 100) / 100,
            totalPayrollLagPrincipal: Math.round((parseFloat(rows[0]?.payroll_lag_principal) || 0) * 100) / 100,
        };
    }

    /**
     * Compatibility seam retained for existing UI consumers. Payroll-lag
     * credits are no longer offered as manual adjustments: eligible principal
     * offsets are automatically netted in the closure principal calculation.
     */
    private async getAutoPayrollLagCredit(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        asOfDate: Date,
        mbno?: string,
    ): Promise<number> {
        // The predecessor payment is already classified out of successor-loan
        // principal in getLedgerHistoryTotals(). It is not an additional
        // closure credit/adjustment, so keep this compatibility seam at zero.
        return 0;
    }

    /**
     * Sums the TRUE reducing-balance interest (loan_rb_schedule.rb_interest):
     * once restricted to installments 1..k (the ones whose due month has
     * started by the closure point — "RBInterestTillClosure" in the spec),
     * and once across the whole original schedule (used to back out the
     * compulsory Slot 1/2 interest, since that was spread evenly into
     * instal_amt at disbursement and never stored as its own line item —
     * delayInterest = instal_amt*n − loan_amt − totalRBInterestFullSchedule
     * is algebraically exact, no re-derivation from application date needed).
     *
     * Loans disbursed before loan_rb_schedule existed have no rows here —
     * hasRbSchedule tells the caller to fall back to the old flat-interest
     * method instead, since there's no true RB data to reconcile against.
     */
    private async getRbScheduleTotals(
        runner: DataSource | QueryRunner,
        loancaseno: string,
        mbno: string,
        loantype: string,
        uptoInstallmentNo: number,
    ): Promise<{ rbInterestTillClosure: number; totalRBInterestFullSchedule: number; hasRbSchedule: boolean }> {
        const rows = await runner.query(
            `SELECT installment_no, rb_interest FROM loan_rb_schedule
             WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3`,
            [mbno, loantype, loancaseno],
        );
        if (rows.length === 0) {
            return { rbInterestTillClosure: 0, totalRBInterestFullSchedule: 0, hasRbSchedule: false };
        }
        let rbInterestTillClosure = 0;
        let totalRBInterestFullSchedule = 0;
        for (const r of rows) {
            const v = parseFloat(r.rb_interest) || 0;
            totalRBInterestFullSchedule += v;
            if (r.installment_no <= uptoInstallmentNo) rbInterestTillClosure += v;
        }
        return {
            rbInterestTillClosure: Math.round(rbInterestTillClosure * 100) / 100,
            totalRBInterestFullSchedule: Math.round(totalRBInterestFullSchedule * 100) / 100,
            hasRbSchedule: true,
        };
    }

    /**
     * Method B — the society's manual/legacy average-principal (AP) closure
     * worksheet. This is now the app's ONLY closure-interest method (2026-09
     * decision — replaces the former RB-schedule reconciliation, "Method A":
     * compulsorySlotInterest + rbAdjustment against loan_rb_schedule). Full
     * formulas for both methods, including why they used to agree on a
     * conforming loan and diverge on a restructured one, are kept in
     * docs/loan-closure-methods.md so Method A can be restored later without
     * re-deriving it from scratch — this function is the only place that
     * would need to change back.
     *
     * NR (not-yet-recovered) interest is the flat interest actually billed
     * on every installment whose due month has already started but is still
     * unpaid — interestDue, straight from getInstallmentStatus, exactly as
     * it always has been. The remaining genuinely future installments
     * (noOfInstal − k of them, k = installments already due) are settled by
     * averaging the reducing-balance interest across their remaining
     * principal run, rather than summing loan_rb_schedule row by row:
     *
     *   futurePrincipal   = outstandingPrincipal − NRprincipal
     *   firstOpening      = futurePrincipal
     *   AP endpoint       = standard monthly principal EMI
     *   averagePrincipal  = (firstOpening + AP endpoint) / 2
     *   averageRbInterest = averagePrincipal × monthlyRate
     *   apInterest        = (monthlyInterestForEMI − averageRbInterest) × futureCount
     *
     *   closureInterest   = NRinterest + apInterest
     *
     * futureCount = 0 (every installment already due) collapses apInterest
     * to 0, so closureInterest reduces to plain NRinterest on its own —
     * no separate branch needed. Unlike Method A this never reads
     * loan_rb_schedule, so it needs nothing special for a loan that was
     * disbursed before that table existed either.
     */
    private computeApClosureInterest(
        loanAmt: number,
        noOfInstal: number,
        instalAmt: number,
        annualRate: number,
        outstandingPrincipal: number,
        k: number,
        unpaid: InstallmentStatus[],
        rounding: LoanRoundingMode,
        observedPrincipalEmi?: number,
    ): ReturnType<typeof computeApClosureInterest> {
        return computeApClosureInterest(loanAmt, noOfInstal, instalAmt, annualRate, outstandingPrincipal, k, unpaid, rounding, observedPrincipalEmi);
    }

    /**
     * Early closure quote for a loan, per the user's explicit reconciliation
     * spec (must move in lockstep with executeEarlyClosure or the quote and
     * what actually gets posted disagree):
     *
     *   outstandingPrincipal = loan_amt − principal actually paid, read from
     *     loan_repayment_ledger — never derived from remaining EMI amounts
     *     or a cached balance column.
     *   closureInterest = the Method B (AP) formula above — see
     *     computeApClosureInterest's doc comment for the full derivation.
     *   + tiered penal on any installment still unpaid + any manual
     *     adjustment.
     *
     * No AP interest, and no flat EMI interest, from installments after the
     * closure point (k) is ever included beyond what the AP formula itself
     * already accounts for — interest on a month that hasn't started yet is
     * never charged twice. Historical ledger rows are only read here, never
     * rewritten.
     *
     * applyRdShare (default true, per the user's spec) additionally quotes
     * how much of finalClosureAmount can be adjusted from the member's RD
     * and Share Value, each retaining a configured minimum balance, RD drawn
     * down before Share — see LoanEligibilityService.getRdShareClosureAdjustment
     * for the actual rule. false shows the figures as if this were switched
     * off (member pays the full amount), matching the frontend's checkbox.
     */
    async calculateEarlyClosure(
        loancaseno: string,
        closureDate?: Date,
        adjustment: number = 0,
        applyRdShare: boolean = true,
        mbno?: string,
        adjustPayrollLag: boolean = false,
        /** ES-556: close on NEXT month's outstanding: the upcoming EMI (cut next month) is treated as already paid. */
        nextMonth: boolean = false,
        /** ES-945: picks the loan when the member holds two open loan types under this case number. */
        loantype?: string,
    ): Promise<any> {
        // loancaseno is NOT unique across members in this schema (legacy case
        // numbers collide between unrelated members' loans) — without mbno
        // scoping this can silently fetch and quote a DIFFERENT member's loan
        // that happens to share the same case number. mbno stays optional
        // only so existing internal callers that already know they hold a
        // unique caseno keep working; the controller always supplies it.
        const loanRows = await this.dataSource.query(
            mbno
                ? `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, rate, penalrate, gracedays, smpenalpct, smpenaldiv, payment_date, delay_months, loan_payment_model
                   FROM loan_master WHERE loancaseno::text = $1 AND mbno = $2 AND ($3::text IS NULL OR loantype = $3::text) ORDER BY (balance > 0) DESC, balance DESC, loantype`
                : `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, rate, penalrate, gracedays, smpenalpct, smpenaldiv, payment_date, delay_months, loan_payment_model
                   FROM loan_master WHERE loancaseno::text = $1`,
            mbno ? [loancaseno, mbno, loantype || null] : [loancaseno]
        );
        assertOneOpenLoanType(loanRows, loancaseno, mbno, loantype); // ES-945
        if (loanRows.length === 0) {
            throw new BadRequestException(`Loan case ${loancaseno} not found in loan_master${mbno ? ` for member ${mbno}` : ''}`);
        }
        // ES-906: a case number shared by several members is refused without the member number (it quoted an arbitrary member)
        if (!mbno && new Set(loanRows.map((r: any) => String(r.mbno))).size > 1) {
            throw new BadRequestException(`Loan case number ${loancaseno} is used by ${new Set(loanRows.map((r: any) => String(r.mbno))).size} members. Give the member number.`);
        }
        const loan = loanRows[0];
        // ES-817: the quote applies the same adjustment rule as the hold and the execute
        {
            const adjRaw: any = adjustment;
            const adjNum = typeof adjRaw === 'string' && adjRaw.trim() === '' ? NaN : Number(adjRaw);
            if (!Number.isFinite(adjNum)) throw new BadRequestException('The closure adjustment must be a number.');
            if (Math.abs(adjNum) > 999_999_999.99 || adjNum < -round2(parseFloat(loan.balance) || 0)) {
                throw new BadRequestException(`The closure adjustment ${adjNum} is not allowed: a reduction can not be more than the outstanding balance ${round2(parseFloat(loan.balance) || 0)}.`);
            }
            adjustment = adjNum;
        }
        // ES-615: the Day-End working date (or today when Day End > Date settings says so for Loan Early Closure)
        const asOf = closureDate && !isNaN(closureDate.getTime())
            ? closureDate
            : postingDateAsDate((await resolvePostingDate(this.dataSource, 'LOAN_EARLY_CLOSURE')).date);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            await this.assertLedgerReconciled(queryRunner, loancaseno, loan);
            const scheduleVersion = await this.getCurrentScheduleVersion(queryRunner, loancaseno, loan, asOf);
            const penaltyPolicy = await this.getLoanPenaltyPolicy(queryRunner, loan.loantype, loancaseno);
            const allDueInstallments = await this.getInstallmentStatus(queryRunner, loancaseno, loan, asOf);
            // ES-522: the installment of the closure month is NOT overdue while the closure date is inside its grace
            // period: it is one of the remaining installments (averaged with the future ones) and carries no flat
            // interest of its own. After the grace period it is an ordinary due (NR) installment, as before.
            const graceInstallment = this.currentMonthInGrace(allDueInstallments, asOf, await this.getEffectiveGraceDay(queryRunner, loan), await this.getClosureGraceEnabled(queryRunner));
            const installments = graceInstallment ? allDueInstallments.filter(i => i !== graceInstallment) : allDueInstallments;
            const unpaid = installments.filter(i => !i.isFullyPaid);
            const k = installments.length;

            const loanAmt = scheduleVersion ? parseFloat(String(scheduleVersion.opening_principal)) : (parseFloat(loan.loan_amt) || 0);
            const instalAmt = scheduleVersion ? parseFloat(String(scheduleVersion.monthly_installment)) : (parseFloat(loan.instal_amt) || 0);
            const noOfInstal = scheduleVersion ? parseInt(String(scheduleVersion.installment_count), 10) : (parseInt(loan.no_of_instal, 10) || 0);
            const annualRate = scheduleVersion ? parseFloat(String(scheduleVersion.annual_rate)) : (parseFloat(loan.rate) || 12);

            const { totalPrincipalPaid: lifetimePrincipalPaid } = await this.getLedgerHistoryTotals(queryRunner, loancaseno, asOf, loan.mbno, loan.loantype);
            const totalPrincipalPaid = scheduleVersion
                ? await this.getVersionPrincipalPaid(queryRunner, loancaseno, loan.mbno, loan.loantype, asOf, scheduleVersion)
                : lifetimePrincipalPaid;
            const payrollLagPrincipalOffset = await this.getPayrollLagPrincipalOffset(
                queryRunner, loancaseno, loan, asOf, scheduleVersion,
            );

            // Every reported line is rounded to a whole rupee (half-up by
            // default), and finalClosureAmount is the SUM OF THOSE ROUNDED
            // LINES — never a separately-rounded total — so the breakdown an
            // operator reads always adds up to the amount they collect, the
            // same way the society's manual worksheet does.
            const rounding = await this.getRoundingMode(queryRunner);
            // ES-522: with "adjustPayrollLag" ON, the delayed predecessor-payroll principal is NOT netted from the loan:
            // the outstanding principal shown (and the base of the AP closure interest) is the new loan's own principal
            // (opening principal - its own monthly principal paid). What the member already paid in that delayed
            // payroll is money owed BACK to him (unless already refunded / tracked), so it is deducted only from the
            // amount he pays at the end (payroll lag refund due), not from the calculation base.
            const payrollLagRefunded = await this.getPayrollLagRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno);
            const payrollLagRefundDue = adjustPayrollLag
                ? round2(Math.max(0, payrollLagPrincipalOffset - payrollLagRefunded))
                : 0;
            // The old-loan INTEREST of the same delayed deductions is owed back too (accounted separately from the principal).
            const payrollLagInterestOffset = await this.getPayrollLagInterestOffset(queryRunner, loancaseno, loan, asOf, scheduleVersion);
            const payrollLagInterestRefunded = await this.getPayrollLagInterestRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno);
            const payrollLagInterestRefundDue = adjustPayrollLag
                ? round2(Math.max(0, payrollLagInterestOffset - payrollLagInterestRefunded))
                : 0;
            let outstandingPrincipal = applyLoanRounding(
                loanAmt - totalPrincipalPaid - (adjustPayrollLag ? 0 : payrollLagPrincipalOffset), rounding,
            );
            let penalInterest = applyLoanRounding(unpaid.reduce((sum, i) => sum + i.penalDue, 0), rounding);

            // In separate-interest mode, the remaining principal determines
            // the legacy projection of the remaining principal slots. This
            // keeps the closure quote aligned with the migrated loan's
            // observed principal EMI even when the first/last principal slice
            // contains rounding or consolidation residue.
            const monthlyPrincipal = scheduleVersion
                ? parseFloat(String(scheduleVersion.monthly_principal))
                : (noOfInstal > 0 ? loanAmt / noOfInstal : 0);
            // `k` is the number of schedule months that have actually started
            // as of the closure date. It is the boundary between NR (due-month)
            // installments and genuinely future installments. Deriving this
            // from outstanding principal loses that boundary when the last due
            // installment is only partly paid — exactly the Slot 1 September
            // case where September is NR and the remaining four installments
            // are future/AP installments.
            let closureK = monthlyPrincipal > 0 ? k : 0;

            // ES-556: "close on next month's outstanding". For a regular payer (no NR) the upcoming EMI is cut from
            // payroll next month, so it is treated as ALREADY PAID: its principal comes off the outstanding principal
            // that the closure interest is calculated on, and its own interest/penal drop out (they arrive with the EMI).
            // The member must have no other unpaid due installment (no NR), and no penalty is charged on this quote.
            let unpaidForAp = unpaid;
            let nextMonthInfo: null | { installmentNo: number | null; principal: number; wasInGrace: boolean } = null;
            // Which instalment is "the awaited EMI", and how many OTHER unpaid due instalments (NR) the member has. The window
            // uses this to disable the option up front instead of waiting for the server to refuse it.
            const awaitedEmi = graceInstallment ?? (unpaid.length ? unpaid[unpaid.length - 1] : null);
            const nrOthers = unpaid.filter(i => i !== awaitedEmi);
            const nextMonthNrAllowed = await this.getNextMonthAllowNr(queryRunner);
            const nextMonthOption = {
                available: nrOthers.length === 0 || nextMonthNrAllowed,
                nrCount: nrOthers.length,
                allowedWithNr: nextMonthNrAllowed,
                reason: nrOthers.length > 0 && !nextMonthNrAllowed ? this.nextMonthNrMessage(loancaseno, nrOthers.length) : null,
            };
            if (nextMonth) {
                if (!nextMonthOption.available) {
                    throw new BadRequestException(this.nextMonthNrMessage(loancaseno, nrOthers.length));
                }
                const nextEmi = awaitedEmi;
                unpaidForAp = nrOthers;
                penalInterest = applyLoanRounding(nrOthers.reduce((sum, i) => sum + i.penalDue, 0), rounding);
                const emiPrincipal = nextEmi
                    ? round2(nextEmi.principalDue)
                    : round2(Math.min(monthlyPrincipal, Math.max(0, outstandingPrincipal)));
                if (!(emiPrincipal > 0)) {
                    throw new BadRequestException(`Loan ${loancaseno} has no EMI principal left to receive next month; use the normal early closure.`);
                }
                outstandingPrincipal = applyLoanRounding(Math.max(0, outstandingPrincipal - emiPrincipal), rounding);
                // a due installment is already inside k (now simply paid); a grace / not-yet-due one was a "future" one and
                // must leave the future count too. Any other unpaid due instalment (NR, only when the rule allows it) stays
                // in unpaidForAp / penalInterest above and is settled as NR.
                if (!nextEmi || !unpaid.includes(nextEmi)) closureK = closureK + 1;
                nextMonthInfo = { installmentNo: nextEmi ? nextEmi.installmentNo : null, principal: emiPrincipal, wasInGrace: !!graceInstallment };
            }

            const observedPrincipalRows = scheduleVersion ? [] : await queryRunner.query(
                `SELECT principal_amount, COUNT(*)::int AS frequency
                 FROM loan_repayment_ledger
                 WHERE loancaseno = $1 AND mbno = $2
                   AND payment_date <= $3 AND is_payroll_lag_credit = false
                   AND principal_amount > 0
                 GROUP BY principal_amount
                 ORDER BY frequency DESC, principal_amount DESC LIMIT 1`,
                [loancaseno, loan.mbno, asOf],
            );
            const observedPrincipalEmi = scheduleVersion
                ? parseFloat(String(scheduleVersion.monthly_principal))
                : parseFloat(observedPrincipalRows[0]?.principal_amount);

            const {
                nrPrincipal, nrInterest, futureInstallmentCount, averageRemainingPrincipal,
                averageRbInterest, apInterest, closureInterest,
            } = this.computeApClosureInterest(
                loanAmt, noOfInstal, instalAmt, annualRate, outstandingPrincipal, closureK, unpaidForAp, rounding,
                loan.loan_payment_model === 'SEPARATE_INTEREST' && Number.isFinite(observedPrincipalEmi)
                    ? observedPrincipalEmi : undefined,
            );

            // The post-effective-date payroll-lag principal was deducted from
            // closure principal above. It is not a manual adjustment and is
            // never counted as an installment payment.
            const suggestedAdjustment = -(await this.getAutoPayrollLagCredit(queryRunner, loancaseno, asOf, loan.mbno));
            const finalClosureAmount = applyLoanRounding(
                outstandingPrincipal + closureInterest + penalInterest + adjustment - payrollLagRefundDue - payrollLagInterestRefundDue, rounding,
            );

            const rdShareAdjustment = applyRdShare
                ? await this.loanEligibility.getRdShareClosureAdjustment(loan.mbno, finalClosureAmount, loancaseno)
                : null;
            const payableByMember = rdShareAdjustment ? rdShareAdjustment.payableByMember : finalClosureAmount;
            // What the RD / Share adjustment WOULD be, so the window can show the member's RD and Share even while the
            // option is unticked. Display only: it never changes payableByMember.
            let rdSharePreview = rdShareAdjustment;
            if (!rdSharePreview) {
                try { rdSharePreview = await this.loanEligibility.getRdShareClosureAdjustment(loan.mbno, finalClosureAmount, loancaseno); }
                catch { rdSharePreview = null; }
            }

            // Full history so an operator never has to re-derive or ask for
            // this separately before deciding — see the Transaction Flow
            // Atlas §1b and this session's UI audit (loan_master.
            // consolidated_into_loancaseno already existed but was never
            // surfaced; loan_repayment_ledger/loan_rb_schedule likewise).
            const consolidationHistory = await this.getConsolidationHistory(queryRunner, loancaseno, loan.mbno, loan.loantype);
            const allRepaymentHistory = await this.getRepaymentHistory(queryRunner, loancaseno, loan.mbno, loan.loantype);
            const payrollAdjustments = allRepaymentHistory
                .filter(r => r.isPayrollLagCredit)
                .map(r => ({
                    date: r.date,
                    principal: r.principal,
                    interest: r.interest,
                    total: round2(r.principal + r.interest + r.penal),
                    receiptNo: r.receiptNo,
                    predecessorLoanCaseNo: consolidationHistory.absorbedCases[0]?.loancaseno ?? null,
                    affectsOutstandingBalance: new Date(`${r.date.slice(0, 10)}T00:00:00`)
                        >= new Date(`${String(scheduleVersion?.effective_date ?? loan.payment_date).slice(0, 10)}T00:00:00`),
                    countsTowardCurrentInstallments: false,
                }));
            const rbSchedule = await this.getRbSchedule(queryRunner, loancaseno, loan.mbno, loan.loantype);

            return {
                loanCaseNo: loancaseno,
                closureDate: toLocalDateString(asOf),
                outstandingPrincipal,
                payrollLagPrincipalOffset,
                // ES-522
                currentMonthInGrace: graceInstallment ? {
                    installmentNo: graceInstallment.installmentNo,
                    dueDate: toLocalDateString(graceInstallment.dueDate),
                    principalDue: graceInstallment.principalDue,
                } : null,
                adjustPayrollLag,
                nextMonth,
                nextMonthInfo,
                nextMonthOption,
                payrollLagRefunded,
                payrollLagRefundDue,
                payrollLagInterestOffset,
                payrollLagInterestRefunded,
                payrollLagInterestRefundDue,
                /** What is actually still on the loan account in the ledger after the delayed payroll (and any refund). */
                ledgerPrincipal: round2(outstandingPrincipal - payrollLagRefundDue),
                // Method B (AP) breakdown — see computeApClosureInterest's doc
                // comment. nrPrincipal/nrInterest are the flat amounts still
                // owed on installments already due; the average* fields and
                // apInterest cover the genuinely future installments.
                nrPrincipal,
                nrInterest,
                futureInstallmentCount,
                averageRemainingPrincipal,
                averageRbInterest,
                apInterest,
                closureInterest,
                penalInterest,
                penaltyPolicy: {
                    enabled: penaltyPolicy.enabled,
                    annualRate: penaltyPolicy.annualRate,
                    activationDate: penaltyPolicy.activationDate ? toLocalDateString(penaltyPolicy.activationDate) : null,
                },
                adjustment,
                /** Compatibility field; payroll-lag credits are now applied
                 *  automatically to closure principal above, never manually. */
                suggestedAdjustment,
                finalClosureAmount,
                /** Which rounding rule produced the figures above — shown so a
                 *  closure can be reconciled against the manual worksheet. */
                roundingMode: rounding,
                // RD/Share adjustment toward closure (Modify Business Rules
                // spec: ₹1,000 minimum retained in each, RD before Share).
                // null when applyRdShare is false (member pays the full
                // finalClosureAmount, exactly as before this feature existed).
                applyRdShare,
                rdShareAdjustment,
                rdSharePreview,
                payableByMember,
                // Raw ingredients behind the figures above — exposed purely so
                // the frontend can show its work (e.g. "Outstanding Principal
                // = Loan Amount − Principal Paid") instead of just the
                // computed totals.
                loanAmt,
                originationLoanAmt: parseFloat(loan.loan_amt) || 0,
                effectiveSchedule: scheduleVersion ? {
                    versionNo: Number(scheduleVersion.version_no),
                    source: scheduleVersion.source,
                    effectiveDate: toLocalDateString(new Date(scheduleVersion.effective_date)),
                    firstDueMonth: toLocalDateString(this.firstDueMonthStart(scheduleVersion)),
                    openingPrincipal: round2(parseFloat(String(scheduleVersion.opening_principal)) || 0),
                    monthlyPrincipal: round2(parseFloat(String(scheduleVersion.monthly_principal)) || 0),
                    installmentCount: Number(scheduleVersion.installment_count),
                    delayMonths: Number(scheduleVersion.delay_months),
                } : null,
                instalAmt,
                noOfInstal,
                totalPrincipalPaid,
                // For display context only — how far into its term this loan
                // is. totalInstallments is the full contracted term;
                // paidInstallments counts only installments already due (k)
                // that are fully settled — future (not-yet-due) installments
                // are neither "paid" nor part of k.
                totalInstallments: noOfInstal,
                paidInstallments: k - unpaid.length,
                unpaidInstallments: unpaid.map(i => ({
                    installmentNo: i.installmentNo,
                    dueDate: toLocalDateString(i.dueDate),
                    principalDue: i.principalDue,
                    interestDue: i.interestDue, // flat, informational — what regular billing would have charged
                    penalDue: i.penalDue,
                    monthsOverdue: i.monthsOverdue,
                    tier: i.tier,
                })),
                // Full history — no re-calculation or separate lookup needed
                // to see what this loan absorbed, what it was paid with, or
                // its amortization schedule.
                consolidationHistory,
                payrollAdjustments,
                // Predecessor payroll is disclosed in payrollAdjustments, not
                // presented as a repayment row on this successor loan.
                repaymentHistory: allRepaymentHistory.filter(r => !r.isPayrollLagCredit),
                rbSchedule,
            };
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Executes an early closure — unlike calculateEarlyClosure (a read-only
     * quote), this actually settles the loan, using the identical
     * outstandingPrincipal/closureInterest reconciliation rule (see that
     * function's doc comment) so the quote and what actually gets posted
     * never disagree. Paying the quoted amount through the regular
     * recordLoanRepayment() waterfall does NOT fully close a loan out: that
     * waterfall only reconciles installments already due, so any genuinely
     * future (not-yet-started-month) installments' principal gets dumped as
     * an undifferentiated "prepayment" with no per-installment ledger entry —
     * loan_master.balance reaches zero, but due-status/EMI-schedule still
     * show those future installments as unpaid. This writes a proper ledger
     * entry for every remaining installment, due or not — future ones
     * principal-only, since interest on a month that hasn't started is never
     * charged — plus a single lump interest-reconciliation entry (the
     * compulsory Slot 1/2 interest plus the RB-vs-flat true-up, which isn't
     * attributable to any one installment) and any manual adjustment, before
     * zeroing the balance.
     */
    async executeEarlyClosure(
        loancaseno: string,
        closureDate?: Date,
        adjustment: number = 0,
        postedBy: string = 'system',
        receiptNo?: string,
        applyRdShare: boolean = true,
        mbno?: string,
        adjustPayrollLag: boolean = false,
        /** ES-556: close on next month's outstanding (see calculateEarlyClosure). */
        nextMonth: boolean = false,
        /**
         * ES-556: dry run for the Past Transaction hold. Runs the whole closure inside the transaction, reads back the
         * rows it wrote and ROLLS EVERYTHING BACK. Nothing is posted; the returned plan is what Pass replays later.
         */
        holdPlan: boolean = false,
        /** ES-945: picks the loan when the member holds two open loan types under this case number. */
        loantype?: string,
    ): Promise<{
        success: boolean;
        message: string;
        finalClosureAmount: number;
        fromRd: number;
        fromShare: number;
        payableByMember: number;
        plan?: EarlyClosurePlan;
    }> {
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();
        let txFinished = false;

        try {
            // See calculateEarlyClosure's matching comment — loancaseno alone
            // is not unique across members here, so this must be mbno-scoped
            // to avoid ever settling a different member's loan that shares
            // the same legacy case number.
            const loanRows = await queryRunner.query(
                mbno
                    ? `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, rate, penalrate, gracedays, smpenalpct, smpenaldiv, payment_date, delay_months, loan_payment_model
                       FROM loan_master WHERE loancaseno::text = $1 AND mbno = $2 AND ($3::text IS NULL OR loantype = $3::text) ORDER BY (balance > 0) DESC, balance DESC, loantype FOR UPDATE`
                    : `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, rate, penalrate, gracedays, smpenalpct, smpenaldiv, payment_date, delay_months, loan_payment_model
                       FROM loan_master WHERE loancaseno::text = $1 FOR UPDATE`,
                mbno ? [loancaseno, mbno, loantype || null] : [loancaseno]
            );
            assertOneOpenLoanType(loanRows, loancaseno, mbno, loantype); // ES-945
            if (loanRows.length === 0) {
                throw new BadRequestException(`Loan case ${loancaseno} not found in loan_master${mbno ? ` for member ${mbno}` : ''}`);
            }
            const loan = loanRows[0];
            const asOf = closureDate && !isNaN(closureDate.getTime())
                ? closureDate
                : postingDateAsDate((await resolvePostingDate(queryRunner, 'LOAN_EARLY_CLOSURE')).date); // ES-615
            await assertPostingDateOpen(queryRunner, asOf); // ES-458
            const currentBalance = parseFloat(loan.balance) || 0;
            if (currentBalance <= 0) {
                throw new BadRequestException(`Loan ${loancaseno} is already fully repaid`);
            }

            // ES-322: the closure adjustment must be a real number, and a reduction can never be more than what is
            // still outstanding (a huge negative figure would close the loan for almost nothing)
            const adjustmentValue = typeof adjustment === 'string' && (adjustment as string).trim() === '' ? NaN : Number(adjustment);
            if (!Number.isFinite(adjustmentValue)) {
                throw new BadRequestException('The closure adjustment must be a number.');
            }
            if (Math.abs(adjustmentValue) > 999_999_999.99 || adjustmentValue < -round2(currentBalance)) {
                throw new BadRequestException(`The closure adjustment ${adjustmentValue} is not allowed: a reduction can not be more than the outstanding balance ${round2(currentBalance)}.`);
            }
            adjustment = adjustmentValue;

            // A loan with an open re-agreement (applied / sanctioned / vouchered, not yet passed) cannot be
            // closed early: closing it would strand the re-agreement, which still points at this case.
            const openReagreement = await queryRunner.query(
                `SELECT reagreement_no, status FROM loan_reagreements
                 WHERE mbno = $1 AND old_loancaseno::text = $2 AND status IN ('APPLIED','SANCTIONED','VOUCHERED') LIMIT 1`,
                [loan.mbno, loancaseno]
            );
            if (openReagreement.length > 0) {
                throw new BadRequestException(
                    `Loan ${loancaseno} has an open re-agreement (${openReagreement[0].reagreement_no}, ${openReagreement[0].status}); cancel it or pass it before an early closure.`
                );
            }

            await this.assertLedgerReconciled(queryRunner, loancaseno, loan);

            // one pending voucher per loan: an immediate closure is refused while a repayment / closure hold is waiting
            // (the dry run that builds a hold is checked by the hold service, under its own lock)
            if (!holdPlan) {
                await lockLoanForPendingVoucher(queryRunner, loan.mbno, loancaseno);
                await assertNoPendingVoucher(queryRunner, loan.mbno, loancaseno, 'close the loan early');
            }

            const scheduleVersion = await this.getCurrentScheduleVersion(queryRunner, loancaseno, loan, asOf);
            const noOfInstal = scheduleVersion ? parseInt(String(scheduleVersion.installment_count), 10) : (parseInt(loan.no_of_instal, 10) || 0);
            const loanAmt = scheduleVersion ? parseFloat(String(scheduleVersion.opening_principal)) : (parseFloat(loan.loan_amt) || 0);
            const instalAmt = scheduleVersion ? parseFloat(String(scheduleVersion.monthly_installment)) : (parseFloat(loan.instal_amt) || 0);
            const annualRate = scheduleVersion ? parseFloat(String(scheduleVersion.annual_rate)) : (parseFloat(loan.rate) || 12);

            // Single shared pooling logic (see getInstallmentStatus's doc
            // comment) — no separate month-bucketed implementation anymore,
            // so this can never disagree with the quote calculateEarlyClosure
            // just showed the operator. includeFuture=true keeps this
            // covering every remaining installment, not just the due ones.
            const installments = await this.getInstallmentStatus(queryRunner, loancaseno, loan, asOf, true);
            // ES-522: same grace rule as the quote: inside the grace period the closure month's installment is treated
            // like a future installment (principal only; its interest is part of the average-principal interest).
            const graceInstallment = this.currentMonthInGrace(installments, asOf, await this.getEffectiveGraceDay(queryRunner, loan), await this.getClosureGraceEnabled(queryRunner));
            if (graceInstallment) {
                graceInstallment.isDue = false;
                graceInstallment.interestDue = 0;
                graceInstallment.penalDue = 0;
            }
            const k = installments.filter(i => i.isDue).length;
            let unpaidDue = installments.filter(i => i.isDue && !i.isFullyPaid);

            // Read historical ledger totals BEFORE this closure's own ledger
            // inserts happen below, or they'd double-count against themselves.
            const { totalPrincipalPaid: lifetimePrincipalPaid } = await this.getLedgerHistoryTotals(queryRunner, loancaseno, asOf, loan.mbno, loan.loantype);
            const totalPrincipalPaid = scheduleVersion
                ? await this.getVersionPrincipalPaid(queryRunner, loancaseno, loan.mbno, loan.loantype, asOf, scheduleVersion)
                : lifetimePrincipalPaid;
            const payrollLagPrincipalOffset = await this.getPayrollLagPrincipalOffset(
                queryRunner, loancaseno, loan, asOf, scheduleVersion,
            );

            // Identical rounding to the quote (see calculateEarlyClosure) —
            // both read the same RULE_LOAN_ROUNDING_MODE, so the figure an
            // operator was shown is the figure that gets posted.
            const rounding = await this.getRoundingMode(queryRunner);
            // ES-522 (same rule as the quote): apPrincipalBasis drives the AP closure interest; outstandingPrincipal is what is
            // really left on the ledger account and is what gets posted. With adjustPayrollLag ON the delayed payroll
            // principal is only netted if it is still owed back to the member (not yet refunded).
            const payrollLagRefunded = await this.getPayrollLagRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno);
            const payrollLagRefundDue = adjustPayrollLag
                ? round2(Math.max(0, payrollLagPrincipalOffset - payrollLagRefunded))
                : 0;
            const postingOffset = adjustPayrollLag ? payrollLagRefundDue : payrollLagPrincipalOffset;
            const payrollLagInterestOffset = await this.getPayrollLagInterestOffset(queryRunner, loancaseno, loan, asOf, scheduleVersion);
            const payrollLagInterestRefunded = await this.getPayrollLagInterestRefunded(queryRunner, loan.mbno, loan.loantype, loancaseno);
            const payrollLagInterestRefundDue = adjustPayrollLag
                ? round2(Math.max(0, payrollLagInterestOffset - payrollLagInterestRefunded))
                : 0;
            let apPrincipalBasis = applyLoanRounding(
                loanAmt - totalPrincipalPaid - (adjustPayrollLag ? 0 : payrollLagPrincipalOffset), rounding,
            );
            let outstandingPrincipal = applyLoanRounding(
                loanAmt - totalPrincipalPaid - postingOffset, rounding,
            );
            // ES-1280: the principal really on the account, with its paise. The figures shown and collected stay in whole rupees,
            // but what is POSTED must be this amount, or the paise stay on member_balances and on the loan head after the loan is
            // closed. The difference goes to the closure's rounding row, on the interest side. A rounding-sized gap uses the loan record.
            let exactPrincipal = round2(loanAmt - totalPrincipalPaid - postingOffset);
            if (Math.abs(currentBalance - exactPrincipal) < 1) exactPrincipal = round2(currentBalance);
            const monthlyPrincipal = scheduleVersion
                ? parseFloat(String(scheduleVersion.monthly_principal))
                : (noOfInstal > 0 ? loanAmt / noOfInstal : 0);
            // Keep execution's NR/future boundary identical to the quote;
            // deriving it from balance alone mishandles a partial current EMI.
            let closureK = k;

            // ES-556: same "next month's outstanding" rule as the quote (see calculateEarlyClosure): the upcoming EMI is
            // treated as already paid, so it is not posted by this closure at all (it arrives through its own payment).
            let nextMonthPrincipal = 0;
            if (nextMonth) {
                // same rule as the quote: the awaited EMI is the grace one, else the latest unpaid due one; every other unpaid
                // due instalment is NR, which is refused unless Business Rules allow it
                const awaitedDue = graceInstallment ?? (unpaidDue.length ? unpaidDue[unpaidDue.length - 1] : null);
                const nrOthers = unpaidDue.filter(i => i !== awaitedDue);
                if (nrOthers.length > 0 && !(await this.getNextMonthAllowNr(queryRunner))) {
                    throw new BadRequestException(this.nextMonthNrMessage(loancaseno, nrOthers.length));
                }
                const nextEmi = awaitedDue
                    ?? [...installments].sort((a, b) => a.installmentNo - b.installmentNo).find(i => !i.isFullyPaid && i.principalDue > 0)
                    ?? null;
                nextMonthPrincipal = nextEmi
                    ? round2(nextEmi.principalDue)
                    : round2(Math.min(monthlyPrincipal, Math.max(0, outstandingPrincipal)));
                if (!(nextMonthPrincipal > 0)) {
                    throw new BadRequestException(`Loan ${loancaseno} has no EMI principal left to receive next month; use the normal early closure.`);
                }
                if (nextEmi) {
                    nextEmi.principalDue = 0;
                    nextEmi.interestDue = 0;
                    nextEmi.penalDue = 0;
                    nextEmi.isFullyPaid = true;
                }
                apPrincipalBasis = applyLoanRounding(Math.max(0, apPrincipalBasis - nextMonthPrincipal), rounding);
                outstandingPrincipal = applyLoanRounding(Math.max(0, outstandingPrincipal - nextMonthPrincipal), rounding);
                exactPrincipal = round2(Math.max(0, exactPrincipal - nextMonthPrincipal)); // ES-1280
                unpaidDue = nrOthers;
                // a due installment is already inside k; a grace / not-yet-due one was counted as future and must leave it
                if (!nextEmi || !nextEmi.isDue) closureK = closureK + 1;
            }

            // Method B (AP) closure interest — see calculateEarlyClosure /
            // computeApClosureInterest's doc comment for the full formula.
            // apInterest (the genuinely-future-installments component) isn't
            // attributable to any one installment, so it's posted as a single
            // lump row below; nrInterest (already-due installments) is posted
            // naturally per-installment in the loop, same as it always was.
            const { apInterest, futureInstallmentCount, closureInterest } = this.computeApClosureInterest(
                loanAmt, noOfInstal, instalAmt, annualRate, apPrincipalBasis, closureK, unpaidDue, rounding,
                scheduleVersion ? monthlyPrincipal : undefined,
            );

            // Preserve the predecessor lag's no-installment-count rule. At
            // actual settlement, apply its principal offset to the final
            // future principal slice (then earlier future slices if needed),
            // so posted principal rows reconcile to the net closure principal.
            let payrollOffsetRemaining = postingOffset;
            for (const inst of [...installments].reverse()) {
                if (inst.isDue || inst.principalDue <= 0 || payrollOffsetRemaining <= 0) continue;
                const applied = Math.min(inst.principalDue, payrollOffsetRemaining);
                inst.principalDue = round2(inst.principalDue - applied);
                payrollOffsetRemaining = round2(payrollOffsetRemaining - applied);
            }
            if (payrollOffsetRemaining > 0.01) {
                throw new BadRequestException(
                    `Payroll-lag principal offset ₹${payrollLagPrincipalOffset.toFixed(2)} exceeds the remaining future principal schedule; closure was stopped for review.`,
                );
            }

            let rawPenalInterest = 0;
            let rawInterestPosted = 0;
            // What the per-installment rows below actually carry, at their own
            // natural precision. The reported totals are rounded to whole
            // rupees, so this is what the rounding-adjustment row at the end
            // reconciles against — without it the posted rows would no longer
            // sum to finalClosureAmount.
            let rawPrincipalPosted = 0;

            // ES-450: the principal rows posted below must add up to the principal that is really outstanding. After
            // advance payments the per-installment schedule still showed full principal for installments that advance
            // payments had already covered, so closing the loan posted that principal a second time (a 50,000 loan ended
            // with 58,333 of principal in the ledger) and one large negative "Rounding Adjustment" row hid the
            // difference. Any excess is taken off the LAST future installments first (then off due ones), so the rows
            // sum to the exact principal. A shortfall is not invented: it stops at the rounding guard below, except paise left
            // by the schedule's own rounding, which go on the last installment (ES-1280).
            {
                const rowsToPost = installments.filter((i) => !(i.isFullyPaid || (!i.isDue && i.principalDue <= 0)));
                let excess = round2(rowsToPost.reduce((s, i) => s + i.principalDue, 0) - exactPrincipal);
                const last = [...rowsToPost].sort((a, b) => b.installmentNo - a.installmentNo)[0];
                if (excess < 0 && excess > -1 && last) {
                    last.principalDue = round2(last.principalDue - excess);
                } else if (excess > 0.004) {
                    for (const inst of [...rowsToPost].sort((a, b) => Number(a.isDue) - Number(b.isDue) || b.installmentNo - a.installmentNo)) {
                        if (excess <= 0.004) break;
                        const cut = Math.min(inst.principalDue, excess);
                        inst.principalDue = round2(inst.principalDue - cut);
                        excess = round2(excess - cut);
                    }
                }
            }

            for (const inst of installments) {
                if (inst.isFullyPaid || (!inst.isDue && inst.principalDue <= 0)) continue;

                // Already-due installments carry their own flat interest, as
                // always. A genuinely future (not-yet-due) installment's
                // interest is covered entirely by the single AP lump row
                // below instead — it isn't attributable to any one
                // installment — so its row here is principal (and penal,
                // always 0 for a future row) only. inst.interestDue and
                // inst.penalDue are already 0 for a future installment, per
                // getInstallmentStatus.
                const interestForRow = inst.isDue ? inst.interestDue : 0;
                rawInterestPosted += interestForRow;
                rawPenalInterest += inst.penalDue;
                rawPrincipalPosted += inst.principalDue;

                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue,
                         receipt_no, narration, posted_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                    [
                        loan.mbno, loancaseno, loan.loantype, asOf,
                        inst.dueDate.getMonth() + 1, inst.dueDate.getFullYear(),
                        Math.round((inst.principalDue + interestForRow + inst.penalDue) * 100) / 100,
                        inst.principalDue, interestForRow, inst.penalDue, inst.monthsOverdue,
                        receiptNo || null,
                        inst.isDue ? `Early Closure - Installment #${inst.installmentNo}` : `Early Closure - Future Installment #${inst.installmentNo} (principal only)`,
                        postedBy,
                    ]
                );
            }

            if (futureInstallmentCount > 0 && apInterest !== 0) {
                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$7,0,0,$8,$9,$10)`,
                    [
                        loan.mbno, loancaseno, loan.loantype, asOf, asOf.getMonth() + 1, asOf.getFullYear(),
                        apInterest, receiptNo || null,
                        `Early Closure - AP Closure Interest (average-principal method, ${futureInstallmentCount} future installment(s))`,
                        postedBy,
                    ]
                );
            }

            // No separate day-prorated "stub" interest charge — interest is
            // never day-prorated in this system.
            if (adjustment !== 0) {
                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$7,0,0,$8,'Early Closure - Applicable Adjustment',$9)`,
                    [loan.mbno, loancaseno, loan.loantype, asOf, asOf.getMonth() + 1, asOf.getFullYear(), adjustment, receiptNo || null, postedBy]
                );
            }

            // ES-522: the old-loan interest of the delayed payroll deductions that is owed back to the member is posted as
            // its OWN row (negative interest), separate from the delayed principal, so the closure rows still add up to
            // the final amount actually collected.
            if (payrollLagInterestRefundDue > 0) {
                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$7,0,0,$8,$9,$10)`,
                    [
                        loan.mbno, loancaseno, loan.loantype, asOf, asOf.getMonth() + 1, asOf.getFullYear(),
                        -payrollLagInterestRefundDue, receiptNo || null,
                        'Early Closure - Delayed old-loan payroll interest returned to member (netted)', postedBy,
                    ]
                );
            }

            // mbno-scoped — the single most important place this matters:
            // without it, closing a loan whose case number collides with
            // another member's could zero out the WRONG member's balance.
            // ALSO loantype-scoped — loancaseno collides within a single
            // member too (see the matching comment on recordLoanRepayment's
            // balance UPDATE above); a bare zero-out here would wrongly zero
            // a same-numbered sibling case's balance as well.
            await this.closeLoanAccountSideEffects(queryRunner, loancaseno, loan, exactPrincipal, postedBy);

            const penalInterest = applyLoanRounding(rawPenalInterest, rounding);
            // The net outstanding principal and future principal rows already
            // include the post-consolidation payroll-lag offset, matching the
            // read-only quote exactly.
            const finalClosureAmount = applyLoanRounding(
                outstandingPrincipal + closureInterest + penalInterest + adjustment - payrollLagInterestRefundDue, rounding,
            );

            // The per-installment rows above were posted at their own natural
            // precision, while every reported figure is rounded to a whole
            // rupee — so without this the ledger would no longer sum to the
            // amount actually collected. One explicit row carries that
            // difference instead of leaving it as an unexplained gap.
            const postedSoFar = rawPrincipalPosted + rawInterestPosted + rawPenalInterest
                + (futureInstallmentCount > 0 ? apInterest : 0) + adjustment - payrollLagInterestRefundDue;
            const roundingDelta = Math.round((finalClosureAmount - postedSoFar) * 100) / 100;
            // ES-450: rounding to a whole rupee can move the figure by less than one rupee. Anything bigger means the
            // posted rows do not add up to the closure amount, and a "rounding" row must never hide that: stop, roll back.
            // ES-493: the closure figure is the sum of components that are each rounded (outstanding principal,
            // interest, penal, then the final amount again), while the posted rows carry the raw values. With the
            // UP/DOWN modes every one of those four roundings can move up to a whole rupee, so the allowed difference
            // is 4 rupees. A real mismatch (e.g. the old 8,333 case) is far larger and is still refused.
            if (Math.abs(roundingDelta) > 4.01) {
                throw new BadRequestException(
                    `Early closure of loan ${loancaseno} was stopped for review: the posted rows differ from the closure amount by ₹${roundingDelta.toFixed(2)}, which is more than rounding. Nothing was posted.`,
                );
            }
            if (roundingDelta < 0) {
                // ES-1280: a repayment row can not be negative (ck_loan_repayment_ledger_payment_not_negative), so an amount rounded
                // DOWN is taken off the interest of the closure's own row with the most interest, and the row says so.
                const [reducedRows] = await queryRunner.query(
                    `UPDATE loan_repayment_ledger
                     SET interest_amount = interest_amount + $1::numeric, payment_amount = payment_amount + $1::numeric,
                         narration = LEFT(narration || $2::text, 250)
                     WHERE id = (SELECT id FROM loan_repayment_ledger
                                 WHERE mbno = $3 AND loancaseno::text = $4 AND loantype = $5 AND payment_date = $6
                                   AND receipt_no IS NOT DISTINCT FROM $7 AND narration LIKE 'Early Closure - %'
                                   AND payment_amount + $1::numeric >= 0
                                 ORDER BY interest_amount DESC, payment_amount DESC, id DESC LIMIT 1)
                     RETURNING id`,
                    [roundingDelta, `, less ${Math.abs(roundingDelta).toFixed(2)} rounding (${rounding})`,
                        loan.mbno, loancaseno, loan.loantype, asOf, receiptNo || null],
                );
                if (!reducedRows?.length) {
                    throw new BadRequestException(`Early closure of loan ${loancaseno} was stopped: the rounding of ₹${roundingDelta.toFixed(2)} could not be placed. Nothing was posted.`);
                }
            } else if (roundingDelta > 0) {
                await queryRunner.query(
                    `INSERT INTO loan_repayment_ledger
                        (mbno, loancaseno, loantype, payment_date, payment_month, payment_year, payment_amount,
                         principal_amount, interest_amount, penal_amount, months_overdue, receipt_no, narration, posted_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$7,0,0,$8,$9,$10)`,
                    [
                        loan.mbno, loancaseno, loan.loantype, asOf, asOf.getMonth() + 1, asOf.getFullYear(),
                        roundingDelta, receiptNo || null,
                        `Early Closure - Rounding Adjustment (${rounding})`,
                        postedBy,
                    ]
                );
            }

            // RD/Share adjustment toward closure — re-derived fresh here
            // rather than trusting whatever the operator's earlier quote
            // said, same principle as outstandingPrincipal/closureInterest
            // above. RD is withdrawn via the real RD service (so it goes
            // through the same closed-year guard, minimum-balance check and
            // FIFO installment draw-down as any other RD withdrawal); Share
            // is debited directly since this app has no dedicated Share
            // ledger of its own to post through. Neither posts to
            // loan_repayment_ledger — the principal/interest/penal/
            // adjustment rows above already sum to finalClosureAmount
            // regardless of payment source; this only records WHERE that
            // money came from, on the RD/Share side.
            const { fromRd, fromShare } = await this.applyRdShareForClosure(
                queryRunner, loancaseno, loan, finalClosureAmount, asOf, postedBy, applyRdShare,
            );
            const payableByMember = Math.round((finalClosureAmount - fromRd - fromShare) * 100) / 100;

            if (adjustPayrollLag && (payrollLagRefundDue > 0 || payrollLagInterestRefundDue > 0)) {
                await this.recordPayrollLagRefund(queryRunner, {
                    mbno: loan.mbno, loantype: loan.loantype, loancaseno, principal: payrollLagRefundDue, interest: payrollLagInterestRefundDue, refundedOn: asOf,
                    voucherNo: receiptNo ?? null, narration: 'Netted against early-closure payment (delayed predecessor payroll principal and interest, accounted separately)',
                    recordedBy: postedBy, kind: 'NETTED_AT_CLOSURE',
                });
            }

            if (holdPlan) {
                // ES-556: read back exactly what this closure would post, then undo all of it.
                if (!receiptNo) throw new BadRequestException('A hold plan needs the voucher number as receiptNo.');
                const planRows = await queryRunner.query(
                    `SELECT payment_month, payment_year, payment_amount, principal_amount, interest_amount, penal_amount, months_overdue, narration
                     FROM loan_repayment_ledger
                     WHERE receipt_no = $1 AND loancaseno::text = $2 AND mbno = $3 AND loantype = $4 ORDER BY id`,
                    [receiptNo, loancaseno, loan.mbno, loan.loantype],
                );
                const rows = planRows.map((r: any) => ({
                    month: Number(r.payment_month), year: Number(r.payment_year),
                    amount: parseFloat(r.payment_amount) || 0, principal: parseFloat(r.principal_amount) || 0,
                    interest: parseFloat(r.interest_amount) || 0, penal: parseFloat(r.penal_amount) || 0,
                    monthsOverdue: Number(r.months_overdue) || 0, narration: String(r.narration ?? ''),
                }));
                const plan: EarlyClosurePlan = {
                    mbno: String(loan.mbno), loancaseno: String(loancaseno), loantype: String(loan.loantype),
                    quotedOn: toLocalDateString(asOf),
                    finalClosureAmount,
                    postedPrincipal: round2(rows.reduce((s: number, r: any) => s + r.principal, 0)),
                    postedInterest: round2(rows.reduce((s: number, r: any) => s + r.interest, 0)),
                    postedPenal: round2(rows.reduce((s: number, r: any) => s + r.penal, 0)),
                    outstandingPrincipal: exactPrincipal, // ES-1280: what Pass takes off the member's loan balance
                    adjustment, adjustPayrollLag, nextMonth, nextMonthPrincipal,
                    payrollLagRefundDue, payrollLagInterestRefundDue,
                    expectedLoanBalance: round2(currentBalance - nextMonthPrincipal),
                    rows,
                };
                await queryRunner.rollbackTransaction();
                txFinished = true;
                return {
                    success: true, message: 'Closure planned (nothing posted).',
                    finalClosureAmount, fromRd, fromShare, payableByMember, plan,
                };
            }
            await queryRunner.commitTransaction();
            txFinished = true;

            const sourceNote = (fromRd > 0 || fromShare > 0)
                ? ` (₹${fromRd.toLocaleString('en-IN')} from RD + ₹${fromShare.toLocaleString('en-IN')} from Share Value applied; ₹${payableByMember.toLocaleString('en-IN')} payable by member)`
                : '';
            return {
                success: true,
                message: `Loan ${loancaseno} closed early as of ${toLocalDateString(asOf)}. Final closure amount: ₹${finalClosureAmount.toLocaleString('en-IN')}${sourceNote}.`,
                finalClosureAmount,
                fromRd,
                fromShare,
                payableByMember,
            };
        } catch (error: any) {
            if (!txFinished) await queryRunner.rollbackTransaction();
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Zero the loan, release a Loan-Against-RD lock and bring the member's loan balance down by the principal that
     * is being closed. Shared by the immediate closure and by the Past Transaction replay (ES-556).
     */
    async closeLoanAccountSideEffects(
        queryRunner: QueryRunner, loancaseno: string, loan: { mbno: string; loantype: string }, outstandingPrincipal: number, postedBy: string,
    ): Promise<void> {
        await queryRunner.query(
            `UPDATE loan_master SET balance = 0 WHERE loancaseno::text = $1 AND mbno = $2 AND loantype = $3`,
            [loancaseno, loan.mbno, loan.loantype],
        );
        // Loan Against RD: release the lock now, BEFORE the RD adjustment, so the loan's own lock can't block the RD
        // being used to settle it.
        await this.releaseRdLienIfClosed(queryRunner, loancaseno, loan.mbno, loan.loantype, postedBy, 'EARLY CLOSURE');

        // BUG FIX 39: ALN is the loan type every real loan uses; emergency loans move emergency_loan_balance, others regularloan.
        const isEmergency = (['ELN', 'ALN', 'A', 'E', 'EMR', 'ADD'].includes((loan.loantype || '').toUpperCase())
            || (loan.loantype || '').toUpperCase().includes('EMERGENCY'));
        if (isEmergency) {
            await queryRunner.query(
                `UPDATE member_balances SET emergency_loan_balance = GREATEST(0, COALESCE(emergency_loan_balance, 0) - $1) WHERE mbno = $2`,
                [outstandingPrincipal, loan.mbno],
            );
        } else {
            await queryRunner.query(
                `UPDATE member_balances SET regularloan = GREATEST(0, COALESCE(regularloan, 0) - $1) WHERE mbno = $2`,
                [outstandingPrincipal, loan.mbno],
            );
        }
    }

    /**
     * RD / Share adjustment toward a closure, derived from what is available NOW (RD before Share). RD goes through the
     * real RD service, Share is debited directly. Shared by the immediate closure and the Past Transaction replay.
     */
    async applyRdShareForClosure(
        queryRunner: QueryRunner, loancaseno: string, loan: { mbno: string }, finalClosureAmount: number,
        asOf: Date, postedBy: string, applyRdShare: boolean,
    ): Promise<{ fromRd: number; fromShare: number }> {
        let fromRd = 0;
        let fromShare = 0;
        if (applyRdShare) {
            const rdShareAdjustment = await this.loanEligibility.getRdShareClosureAdjustment(loan.mbno, finalClosureAmount, loancaseno);
            fromRd = rdShareAdjustment.fromRd;
            fromShare = rdShareAdjustment.fromShare;

            if (fromRd > 0 && rdShareAdjustment.yearcode) {
                await this.rdBalanceEvents.recordWithdrawal(
                    loan.mbno, rdShareAdjustment.yearcode, fromRd, asOf, postedBy,
                    `Applied to loan ${loancaseno} early closure`, queryRunner,
                );
            }
            if (fromShare > 0) {
                const shareUpdateResult = await queryRunner.query(
                    `UPDATE member_balances SET shares = shares - $1
                     WHERE mbno = $2 AND shares - $1 >= $3
                     RETURNING shares`,
                    [fromShare, loan.mbno, rdShareAdjustment.shareMinBalance],
                );
                // queryRunner.query() for a non-SELECT returns [rows[], rowCount]
                const shareRows = shareUpdateResult[0];
                if (shareRows.length === 0) {
                    throw new BadRequestException(
                        `Share Value changed concurrently and no longer supports a ₹${fromShare.toLocaleString('en-IN')} adjustment. Please retry.`,
                    );
                }
            }
        }
        return { fromRd, fromShare };
    }

    /**
     * What a loan actually owes right now, oldest-unpaid-first — used by the
     * repayment screen to show the operator what a payment will be applied
     * against (and what it'll cost, including penal) before they submit,
     * instead of a free-text month/year picker the backend no longer honors.
     */
    // ES-935: `who` (member + loan type) picks one loan when several members share the case number. Without it the old
    // behaviour stays: a case number used by more than one member is refused.
    async getDueStatus(loancaseno: string, asOfDate?: Date, who?: { mbno?: string | number; loantype?: string }): Promise<any> {
        const loanRows = await this.dataSource.query(
            `SELECT mbno, loantype, loan_amt, balance, instal_amt, no_of_instal, penalrate, gracedays, smpenalpct, smpenaldiv, payment_date, delay_months, loan_payment_model
             FROM loan_master WHERE loancaseno::text = $1
               AND ($2::text = '' OR mbno::text = $2) AND ($3::text = '' OR loantype = $3)`,
            [loancaseno, String(who?.mbno ?? ''), String(who?.loantype ?? '')]
        );
        if (loanRows.length === 0) {
            throw new BadRequestException(`Loan case ${loancaseno} not found in loan_master`);
        }
        // ES-391: case numbers of migrated loans are shared between members, and everything below reads the
        // installments and payments by case number alone. For a shared number the figures would mix two members'
        // loans, so refuse instead of showing (or collecting) another member's dues.
        if (loanRows.length > 1) {
            throw new BadRequestException(
                `Loan case number ${loancaseno} is used by ${loanRows.length} members in the migrated data, so its dues cannot be calculated safely. Give the loan a unique case number first.`,
            );
        }
        const loan = loanRows[0];
        // ES-615: dues are shown as on the Day-End working date, not the PC clock
        const asOf = asOfDate && !isNaN(asOfDate.getTime())
            ? asOfDate
            : postingDateAsDate((await resolvePostingDate(this.dataSource, 'LOAN_REPAYMENT')).date);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        try {
            const installments = await this.getInstallmentStatus(queryRunner, loancaseno, loan, asOf, false, true);
            const unpaid = installments.filter(i => !i.isFullyPaid);

            const totalPrincipalDue = Math.round(unpaid.reduce((sum, i) => sum + i.principalDue, 0) * 100) / 100;
            const totalInterestDue = Math.round(unpaid.reduce((sum, i) => sum + i.interestDue, 0) * 100) / 100;
            const totalPenalDue = Math.round(unpaid.reduce((sum, i) => sum + i.penalDue, 0) * 100) / 100;

            // How the constant EMI itself was built — same derivation as
            // calculateEarlyClosure's "How This Was Calculated" trace, just for
            // the EMI amount rather than a closure amount. Purely informational
            // — doesn't affect any due/penal figures above.
            const scheduleVersion = await this.getCurrentScheduleVersion(queryRunner, loancaseno, loan, asOf);
            const loanAmt = scheduleVersion ? parseFloat(String(scheduleVersion.opening_principal)) : (parseFloat(loan.loan_amt) || 0);
            const instalAmt = scheduleVersion ? parseFloat(String(scheduleVersion.monthly_installment)) : (parseFloat(loan.instal_amt) || 0);
            const noOfInstalNum = scheduleVersion ? parseInt(String(scheduleVersion.installment_count), 10) : (parseInt(loan.no_of_instal, 10) || 0);
            const monthlyPrincipal = scheduleVersion
                ? parseFloat(String(scheduleVersion.monthly_principal))
                : (noOfInstalNum > 0 ? Math.round((loanAmt / noOfInstalNum) * 100) / 100 : 0);
            const monthlyInterestForEMI = scheduleVersion
                ? Math.max(0, Math.round((instalAmt - monthlyPrincipal) * 100) / 100)
                : (noOfInstalNum > 0
                    ? Math.round(((instalAmt * noOfInstalNum - loanAmt) / noOfInstalNum) * 100) / 100
                    : 0);
            const totalInterestForEMI = Math.round(monthlyInterestForEMI * noOfInstalNum * 100) / 100;
            const { totalRBInterestFullSchedule, hasRbSchedule } = await this.getRbScheduleTotals(
                queryRunner, loancaseno, loan.mbno, loan.loantype, noOfInstalNum,
            );
            const compulsorySlotInterest = hasRbSchedule ? Math.round((totalInterestForEMI - totalRBInterestFullSchedule) * 100) / 100 : 0;

            return {
                loanCaseNo: loancaseno,
                oldestUnpaidInstallment: unpaid.length > 0 ? unpaid[0].installmentNo : null,
                unpaidInstallments: unpaid.map(i => ({
                    installmentNo: i.installmentNo,
                    dueDate: toLocalDateString(i.dueDate),
                    principalDue: i.principalDue,
                    interestDue: i.interestDue,
                    penalDue: i.penalDue,
                    monthsOverdue: i.monthsOverdue,
                    tier: i.tier,
                    // ES-559: full contracted EMI of this installment (scheduled principal + interest). What is still
                    // owed on it is in principalDue / interestDue / penalDue; principalPaid / interestPaid is what is in already.
                    emiAmount: Math.round((i.monthlyPrincipal + i.monthlyInterest) * 100) / 100,
                    principalPaid: i.principalPaid,
                    interestPaid: i.interestPaid,
                })),
                totalEmi: Math.round(unpaid.reduce((sum, i) => sum + i.monthlyPrincipal + i.monthlyInterest, 0) * 100) / 100,
                totalPrincipalDue,
                totalInterestDue,
                totalPenalDue,
                totalDue: Math.round((totalPrincipalDue + totalInterestDue + totalPenalDue) * 100) / 100,
                // For display context only — how far into its term this loan is.
                // totalInstallments is the full contracted term; paidInstallments
                // counts only installments already due (k = installments.length,
                // since this call doesn't pass includeFuture) that are fully
                // settled — future not-yet-due installments count toward neither.
                totalInstallments: noOfInstalNum,
                paidInstallments: installments.length - unpaid.length,
                emiBreakdown: {
                    loanAmt,
                    instalAmt,
                    noOfInstal: noOfInstalNum,
                    monthlyPrincipal,
                    monthlyInterestForEMI,
                    totalInterestForEMI,
                    totalRBInterestFullSchedule,
                    compulsorySlotInterest,
                    hasRbSchedule,
                },
            };
        } finally {
            await queryRunner.release();
        }
    }

    async getMemberRepaymentHistory(mbno: string): Promise<any[]> {
        // remaining_balance used to be lm.balance — the loan's CURRENT balance,
        // identical on every historical row for that loan instead of what the
        // balance actually was right after each transaction. This computes a
        // true running balance: original principal minus principal paid so far,
        // ordered by id (the order transactions were actually applied in).
        return this.dataSource.query(
            `SELECT
                lrl.id, lrl.loancaseno, lrl.loantype,
                lrl.payment_date, lrl.payment_month, lrl.payment_year,
                lrl.payment_amount, lrl.principal_amount, lrl.interest_amount, lrl.penal_amount, lrl.months_overdue,
                lrl.receipt_no, lrl.narration,
                lm.loan_amt,
                -- Due date: the loan's configured grace day (due date and grace
                -- period are the same concept in this cooperative's model — see
                -- getInstallmentStatus's matching comment), applied to this row's
                -- for-month/for-year. GREATEST(...,1) guards against an
                -- unconfigured (0) grace value landing on the previous month's
                -- last day (Postgres day-0 semantics). LEAST(...,28) avoids
                -- invalid dates (e.g. "Feb 30") without needing the real days-
                -- in-month for what is just a historical display column.
                make_date(
                    lrl.payment_year, lrl.payment_month,
                    LEAST(GREATEST(COALESCE(lm.gracedays, 1), 1), 28)
                ) as due_date,
                lm.loan_amt - SUM(lrl.principal_amount)
                    OVER (PARTITION BY lrl.mbno, lrl.loancaseno ORDER BY lrl.id) as remaining_balance
             FROM loan_repayment_ledger lrl
             LEFT JOIN loan_master lm ON lm.loancaseno::text = lrl.loancaseno AND lm.mbno::text = lrl.mbno::text
             WHERE lrl.mbno = $1 -- ES-977: tagged payroll-lag receipts are repayments of this loan too
             ORDER BY lrl.created_at DESC, lrl.id DESC`,
            [mbno]
        );
    }

    /** `mbno` picks the right member when the same case number exists for more than one member. */
    async getLoanRepaymentSummary(loancaseno: string, mbno?: string, loantype?: string): Promise<any> {
        const rows = await this.dataSource.query(
            `SELECT
                lm.loancaseno, lm.loantype, lm.mbno,
                lm.loan_amt as sanctioned_amount,
                lm.balance as current_balance, -- ES-977: loan_master.balance is the loan's balance (it counts payroll-lag receipts); the statement agrees with it
                lm.no_of_instal as total_installments,
                lm.instal_amt as emi_amount,
                COALESCE(SUM(lrl.payment_amount), 0) as total_paid,
                COALESCE(SUM(lrl.principal_amount), 0) as total_principal_paid,
                COALESCE(SUM(lrl.interest_amount), 0) as total_interest_paid,
                COALESCE(SUM(lrl.penal_amount), 0) as total_penal_paid,
                COUNT(lrl.id) as payments_made
             FROM loan_master lm
             LEFT JOIN loan_repayment_ledger lrl
               ON lrl.loancaseno = lm.loancaseno::text AND lrl.mbno = lm.mbno AND lrl.loantype = lm.loantype
             WHERE lm.loancaseno::text = $1
               AND ($2::text IS NULL OR lm.mbno::text = $2::text)
               AND ($3::text IS NULL OR lm.loantype = $3::text)
             GROUP BY lm.loancaseno, lm.loantype, lm.mbno, lm.loan_amt, lm.balance, lm.no_of_instal, lm.instal_amt
             ORDER BY (lm.balance > 0) DESC, lm.balance DESC, lm.loantype`,
            [loancaseno, mbno ?? null, loantype || null]
        );
        assertOneOpenLoanType(rows.map((r: any) => ({ ...r, balance: r.current_balance })), loancaseno, mbno, loantype); // ES-945
        // ES-906: without the member number a shared case number is refused instead of answering for an arbitrary member
        if (!mbno && new Set(rows.map((r: any) => String(r.mbno ?? ''))).size > 1) {
            throw new BadRequestException(`Loan case number ${loancaseno} is used by several members. Give the member number.`);
        }
        return rows[0] || null;
    }
}
