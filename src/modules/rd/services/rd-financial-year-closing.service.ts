import { Injectable, Optional, BadRequestException, ConflictException, NotFoundException, Logger } from '@nestjs/common';
import { withRdMemo, rdMemo, rdMemoSet } from '../rd-memo';
import { mbnoKey } from '../rd-ledger-inputs';
import { DataSource } from 'typeorm';
import { RdRulesService } from '../rd-rules.service';
import { RdMemberConfigService } from './rd-member-config.service';
import { RdBalanceEventsService } from './rd-balance-events.service';
import { RdPatternEligibilityService } from './rd-pattern-eligibility.service';
import { RdInterestCalculationService, RdDecision, RdDecisionInfo } from './rd-interest-calculation.service';
import { PatternEvaluation } from '../rd-pattern-engine';
import { RdInstallmentInterestResult } from '../rd-installment-interest-calculator';
import { OpeningBalanceInterestResult } from '../rd-opening-balance-interest';
import { SequenceGeneratorService } from '../../shared/services';
import { postRdCdInterest } from '../rd-cd-receipt';
import { toDateOnlyString } from '../rd-date-math';
import { withDeadlockRetry } from '../../shared/utils/deadlock-retry';
import { assertYearHasEnded } from '../../shared/utils/year-ended';

/** The interest is dated the year's last day, and nothing can be posted on a day whose Day-End is done (ES-458). */
const CLOSING_WHEN = "on the last day of the year, before that day's Day-End";

/** ES-1301: how far the year closing that is running (or ran last) has come. */
export interface YearClosingProgress {
    yearcode: number;
    by: string;
    total: number;
    done: number;
    failed: number;
    running: boolean;
}

export interface AuthorityOverride {
    eligible: boolean;
    reason: string;
    by: string;
}

export interface MemberYearClosingResult {
    mbno: string;
    yearcode: number;
    openingBalance: number;
    monthlyRdAmount: number;
    totalInstallmentsDue: number;
    totalInstallmentsPaid: number;
    totalMissed: number;
    paymentPatternDetected: string;
    autoEligibleFullInterest: boolean;
    authorityOverride: boolean | null;
    authorityOverrideReason: string | null;
    finalEligibleFullInterest: boolean;
    rdInstallmentInterest: number;
    openingBalanceInterest: number;
    openingBalanceInterestRate: number;
    totalInterestCredited: number;
    closingBalance: number;
    nextYearcode: number | null;
    rolledForward: boolean;
    rolloverNote: string | null;
    /** the journal voucher of the interest posted to the ledger (DR E1026 / CR L1004); null when no interest was earned */
    interestVoucherNo?: string | null;
}

export interface MemberYearClosingPreview {
    mbno: string;
    patternEvaluation: PatternEvaluation;
    installmentInterest: RdInstallmentInterestResult;
    openingBalanceInterest: OpeningBalanceInterestResult;
    totalInterestIfClosedNow: number;
    currentBalance: number;
    /** ES-629: the member's total interest if the employee ALLOWS (late instalments from the due month) and if DENIES (from the month paid) */
    interestIfAllowed: number;
    interestIfDenied: number;
    patternLabel: string;
    decision: RdDecisionInfo;
}

export type ClosingFilter = 'all' | 'needs' | 'decided' | 'regular';

/** The three review groups of the closing window, defined once so the list filter and the counts always agree. */
export function closingFilterMatches(filter: ClosingFilter, m: Pick<MemberYearClosingPreview, 'decision'>): boolean {
    switch (filter) {
        case 'needs': return !!m.decision?.needsDecision;
        case 'decided': return m.decision?.source === 'SAVED';
        case 'regular': return m.decision?.source === 'AUTO';
        default: return true;
    }
}

/**
 * Financial-year closing — the orchestrator that runs the Step 7 pattern
 * engine and both Step 8 interest calculators for one member+year, then
 * persists the result. Per the user's spec:
 *   - No arrears are carried forward: an unpaid rd_installment_ledger row
 *     for the closed year is simply left as-is (never touched here) — next
 *     year's collection starts fresh at the configured monthly amount.
 *   - The interest RATE actually used is frozen onto rd_financial_year_summary
 *     at closing time, so a later rate change never alters an already-closed
 *     year's figures.
 *   - Authority override is exception-only: closing defaults to the pattern
 *     engine's automatic verdict, and only deviates when the caller
 *     explicitly supplies one (surfaced from the bulk-review screen).
 *   - The member's RD money itself (opening balance + both interests) DOES
 *     roll forward into next year's opening balance — only the DUES don't.
 */
/** ES-1107: both reason columns hold at most this many letters; a longer text used to fail in the database with an unclear message. */
export const MAX_REASON_LENGTH = 250;
function assertReasonLength(reason: string): void {
    if (reason.length > MAX_REASON_LENGTH) throw new BadRequestException(`The reason is too long (${reason.length} letters). Use at most ${MAX_REASON_LENGTH}.`);
}

@Injectable()
export class RdFinancialYearClosingService {
    private readonly logger = new Logger(RdFinancialYearClosingService.name);

    constructor(
        private readonly dataSource: DataSource,
        private readonly rdRules: RdRulesService,
        private readonly memberConfig: RdMemberConfigService,
        private readonly balanceEvents: RdBalanceEventsService,
        private readonly patternEligibility: RdPatternEligibilityService,
        private readonly interestCalculation: RdInterestCalculationService,
        @Optional() private readonly sequenceGenerator?: SequenceGeneratorService,
    ) { }

    /** Every member with any RD footprint this year — configured an amount,
     *  has a balance-event timeline, or has installment ledger rows. Members
     *  who never touched RD this year are simply not in this list, so they
     *  never get a (meaningless) closing record. */
    async listMembersWithActivity(yearcode: number): Promise<string[]> {
        const rows = await this.dataSource.query(
            // ES-581: also every member who holds RD/CD money (the interest is worked out from the ledger, so a migrated
            // member with a balance and no RD rows still belongs here)
            `SELECT DISTINCT mbno::bigint::text AS mbno FROM (
                SELECT mbno::numeric AS mbno FROM rd_member_config WHERE yearcode = $1
                UNION SELECT mbno::numeric FROM rd_balance_events WHERE yearcode = $1
                UNION SELECT mbno::numeric FROM rd_installment_ledger WHERE yearcode = $1
                UNION SELECT mbno::numeric FROM member_balances WHERE COALESCE(compulsory_deposit, 0) > 0
             ) x ORDER BY mbno::bigint::text`,
            [yearcode],
        );
        return rows.map((r: any) => r.mbno);
    }

    /** Read-only look at what closing THIS year would produce right now —
     *  no writes, safe to call for every member on the bulk-review screen
     *  before anyone commits to closing anything. */
    async previewMemberClosing(mbno: string, yearcode: number, overrideEligible?: boolean): Promise<MemberYearClosingPreview> {
        return withRdMemo(() => this.computeMemberPreview(mbno, yearcode, overrideEligible));
    }

    private async computeMemberPreview(mbno: string, yearcode: number, overrideEligible?: boolean): Promise<MemberYearClosingPreview> {
        const [patternEvaluation, totalPreview, currentBalance, both, decisionRow, autoOn] = await Promise.all([
            this.interestCalculation.evaluatePattern(mbno, yearcode),
            this.interestCalculation.previewTotalInterest(mbno, yearcode, overrideEligible),
            rdMemo(`hold:${mbno}`, () => this.balanceEvents.getTotalCurrentHoldings(mbno, yearcode)),
            this.interestCalculation.calculateBothWays(mbno, yearcode),
            this.interestCalculation.loadDecisionRow(mbno, yearcode),
            this.rdRules.getRule('RULE_RD_AUTO_PATTERN_POSTING'),
        ]);
        const interestIfAllowed = Math.round((both.instAllowed + both.opening) * 100) / 100;
        const interestIfDenied = Math.round((both.instDenied + both.opening) * 100) / 100;
        const decision = this.interestCalculation.resolveDecision(decisionRow, autoOn, patternEvaluation.detectedPattern, Math.abs(interestIfAllowed - interestIfDenied) > 0.004);
        const labels: Record<string, string> = { FULLY_REGULAR: 'Fully regular', INITIAL_GAP_RECOVERED: 'Initial gap recovered', LATER_GAP_RECOVERED: 'Later gap recovered', MULTIPLE_GAPS: 'Multiple gaps', GAP_UNRECOVERED: 'Gap unrecovered' };
        return {
            mbno,
            patternEvaluation,
            installmentInterest: totalPreview.installmentInterest,
            openingBalanceInterest: totalPreview.openingBalanceInterest,
            totalInterestIfClosedNow: totalPreview.totalInterest,
            currentBalance,
            interestIfAllowed,
            interestIfDenied,
            patternLabel: labels[patternEvaluation.detectedPattern] ?? patternEvaluation.detectedPattern,
            decision,
        };
    }

    async listHistoryYears() {
        return this.interestCalculation.listHistoryYears();
    }

    /** ES-629: a past financial year of one member, read-only. */
    async explainHistoryYear(mbno: string, fyStartYear: number) {
        const currentStart = await this.interestCalculation.currentFyStartYear(); // ES-1100: working date, not the server clock
        if (!Number.isInteger(fyStartYear) || fyStartYear < 2000 || fyStartYear >= currentStart) {
            throw new BadRequestException('Choose a financial year before the current one.');
        }
        return this.interestCalculation.explainHistory(mbno, fyStartYear);
    }

    /** ES-629: the month-by-month calculation of one member (read-only), for the RD/CD Interest window. */
    async explainMember(mbno: string, yearcode: number) {
        return this.interestCalculation.explain(mbno, yearcode);
    }

    /** ES-629: the employee's Allow / Deny for one member's year. The latest choice replaces the earlier one; a closed year cannot be changed. */
    async setDecision(mbno: string, yearcode: number, decision: RdDecision, reason: string, by: string): Promise<{ saved: RdDecision }> {
        if (decision !== 'ALLOW' && decision !== 'DENY') throw new BadRequestException('The decision must be ALLOW or DENY.');
        const why = String(reason ?? '').trim();
        if (decision === 'ALLOW' && why.length < 3) throw new BadRequestException('Enter the reason for allowing the full interest.');
        assertReasonLength(why); // ES-1107
        if (!String(by ?? '').trim()) throw new BadRequestException('The deciding user is missing.');
        const member = await this.dataSource.query(`SELECT 1 FROM member_master WHERE mbno::numeric = $1::numeric LIMIT 1`, [mbno]);
        if (member.length === 0) throw new NotFoundException(`Member ${mbno} not found.`);
        const fy = await this.dataSource.query(`SELECT 1 FROM yearend WHERE yearcode = $1`, [yearcode]);
        if (fy.length === 0) throw new NotFoundException(`Financial year ${yearcode} not found.`);
        const closed = await this.dataSource.query(`SELECT 1 FROM rd_financial_year_summary WHERE mbno::numeric = $1::numeric AND yearcode = $2 AND closed_at IS NOT NULL`, [mbno, yearcode]);
        if (closed.length > 0) throw new BadRequestException(`The RD/CD year ${yearcode} is already closed for member ${mbno}; the decision can no longer be changed.`);
        await this.dataSource.query(
            `INSERT INTO rd_interest_decision (mbno, yearcode, decision, reason, decided_by, decided_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (mbno, yearcode) DO UPDATE SET decision = EXCLUDED.decision, reason = EXCLUDED.reason, decided_by = EXCLUDED.decided_by, decided_at = NOW()`,
            [mbno, yearcode, decision, why || null, by],
        );
        return { saved: decision };
    }

    /** ES-629: take back a decision (the member goes back to the default: Deny, or Allow when fully regular and automatic posting is on). */
    async clearDecision(mbno: string, yearcode: number): Promise<{ cleared: boolean }> {
        const closed = await this.dataSource.query(`SELECT 1 FROM rd_financial_year_summary WHERE mbno::numeric = $1::numeric AND yearcode = $2 AND closed_at IS NOT NULL`, [mbno, yearcode]);
        if (closed.length > 0) throw new BadRequestException(`The RD/CD year ${yearcode} is already closed for member ${mbno}.`);
        const r = await this.dataSource.query(`DELETE FROM rd_interest_decision WHERE mbno::numeric = $1::numeric AND yearcode = $2 RETURNING id`, [mbno, yearcode]);
        const n = Array.isArray(r) ? (Array.isArray(r[0]) ? r[0].length : r.length) : 0;
        return { cleared: n > 0 };
    }

    /** ES-1040: a batch of members worked out together: everything they need is read with one query per kind, then each member is computed from memory. */
    private async previewBatch(mbnos: string[], yearcode: number): Promise<MemberYearClosingPreview[]> {
        return withRdMemo(async () => {
            await this.interestCalculation.prefetchPage(mbnos, yearcode);
            const holdings = await this.loadHoldingsBatch(mbnos);
            for (const mbno of mbnos) rdMemoSet(`hold:${mbno}`, holdings.get(mbnoKey(mbno)) ?? 0);
            return Promise.all(mbnos.map((mbno) => this.previewMemberClosing(mbno, yearcode)));
        });
    }

    /** member_balances.compulsory_deposit per member, the same figure getTotalCurrentHoldings reads (negative counts as 0). */
    private async loadHoldingsBatch(mbnos: string[]): Promise<Map<string, number>> {
        const out = new Map<string, number>();
        const rows = await this.dataSource.query(
            `SELECT mbno::numeric::bigint::text AS m, COALESCE(SUM(compulsory_deposit), 0)::float AS total FROM member_balances WHERE mbno::numeric = ANY($1::numeric[]) GROUP BY 1`,
            [[...new Set(mbnos.map(mbnoKey))]],
        );
        for (const r of rows || []) out.set(mbnoKey(r.m), Math.round(Math.max(0, Number(r.total || 0)) * 100) / 100);
        return out;
    }

    /** Every member's preview, a few at a time so the database is not asked for hundreds of things at once. */
    private async previewEveryMember(yearcode: number): Promise<MemberYearClosingPreview[]> {
        const allMbnos = await this.listMembersWithActivity(yearcode);
        const out: MemberYearClosingPreview[] = [];
        for (let i = 0; i < allMbnos.length; i += 200) {
            out.push(...await this.previewBatch(allMbnos.slice(i, i + 200), yearcode));
        }
        return out;
    }

    /**
     * ES-1008: `filter` ('needs' | 'decided' | 'regular') is applied to the WHOLE year before the page is cut, so a filter
     * no longer looks only at the 100 members on the current page.
     */
    async previewFinancialYearClosing(
        yearcode: number,
        limit = 200,
        offset = 0,
        filter: ClosingFilter = 'all',
    ): Promise<{ total: number; members: MemberYearClosingPreview[] }> {
        if (filter !== 'all') {
            const rows = (await this.previewEveryMember(yearcode)).filter((m) => closingFilterMatches(filter, m));
            return { total: rows.length, members: rows.slice(offset, offset + limit) };
        }
        const allMbnos = await this.listMembersWithActivity(yearcode);
        const page = allMbnos.slice(offset, offset + limit);
        // ES-1040: one memo for the whole page, so the rules and the year bounds are read once per page, not once per member
        const members = await this.previewBatch(page, yearcode);
        return { total: allMbnos.length, members };
    }

    /** ES-1008: the counts of the whole year (regular / need a decision / decided), not of one page. */
    async closingSummary(yearcode: number): Promise<{ total: number; regular: number; needs: number; decided: number }> {
        const rows = await this.previewEveryMember(yearcode);
        return {
            total: rows.length,
            regular: rows.filter((m) => closingFilterMatches('regular', m)).length,
            needs: rows.filter((m) => closingFilterMatches('needs', m)).length,
            decided: rows.filter((m) => closingFilterMatches('decided', m)).length,
        };
    }

    /** Everything the closing of one member is worked out from (read only). */
    private async closingFigures(mbno: string, yearcode: number, fyEndDate: Date, closedBy: string, override?: AuthorityOverride) {
        const patternEvaluation = await this.interestCalculation.evaluatePattern(mbno, yearcode);
        // ES-629: the employee's saved decision (else the default: Deny, or Allow for a fully regular member while automatic posting is on)
        const resolved = await this.interestCalculation.resolveEffective(mbno, yearcode, patternEvaluation);
        if (!override && resolved.saved) {
            override = { eligible: resolved.saved === 'ALLOW', reason: resolved.reason ?? 'Decision recorded in RD/CD Interest', by: resolved.by ?? closedBy };
        }
        const finalEligible = override?.eligible ?? resolved.effective === 'ALLOW';

        // ES-581: both interest figures and the opening balance come from the member's RD/CD ledger (see rd-ledger-inputs.ts)
        const [installmentResult, openingResult, rate, monthlyRdAmount, openingBalance] = await Promise.all([
            this.interestCalculation.calculateInstallmentInterest(mbno, yearcode, finalEligible),
            this.interestCalculation.calculateOpeningBalanceInterest(mbno, yearcode),
            this.rdRules.getRule('RULE_RD_OPENING_BALANCE_RATE'),
            this.memberConfig.getCurrentAmount(mbno, yearcode, fyEndDate),
            this.interestCalculation.getLedgerOpeningBalance(mbno, yearcode),
        ]);
        return { override, patternEvaluation, finalEligible, installmentResult, openingResult, rate, monthlyRdAmount, openingBalance };
    }

    /** Closes one member's financial year: computes both independent
     *  interest figures, credits them, upserts the audit summary row, and
     *  rolls the resulting balance forward into next year's opening balance
     *  — all inside one transaction, so a failure partway through leaves
     *  nothing half-applied. */
    async closeMemberYear(
        mbno: string,
        yearcode: number,
        closedBy: string,
        override?: AuthorityOverride,
    ): Promise<MemberYearClosingResult> {
        // ES-409: an authority override changes how much interest a member gets, so it must say why and who
        if (override && (!String(override.reason ?? '').trim() || !String(override.by ?? '').trim())) {
            throw new BadRequestException('An authority override needs a reason and the name of the person who approved it.');
        }
        if (override) assertReasonLength(String(override.reason).trim()); // ES-1107
        const existing = await this.dataSource.query(
            `SELECT closed_at FROM rd_financial_year_summary WHERE mbno = $1 AND yearcode = $2`,
            [mbno, yearcode],
        );
        if (existing[0]?.closed_at) {
            throw new BadRequestException(
                `RD financial year ${yearcode} is already closed for member ${mbno} (closed at ${existing[0].closed_at}).`,
            );
        }

        const fyRows = await this.dataSource.query(`SELECT end_date FROM yearend WHERE yearcode = $1`, [yearcode]);
        if (!fyRows[0]?.end_date) throw new NotFoundException(`Financial year ${yearcode} not found.`);
        const fyEndDate: Date = new Date(fyRows[0].end_date);
        // the same rule as Transfer Entries / P&L Year End (ES-969): the interest is dated the year's last day, so not before it
        await assertYearHasEnded(this.dataSource, yearcode, 'The RD/CD year closing', CLOSING_WHEN);

        // ES-1301: one memo for this member's figures, so the same rows and rules are not read again for every figure. It ends
        // before the transaction starts, so nothing that is posted works from a remembered value.
        const figures = await withRdMemo(() => this.closingFigures(mbno, yearcode, fyEndDate, closedBy, override));
        override = figures.override;
        const { patternEvaluation, finalEligible, installmentResult, openingResult, rate, monthlyRdAmount, openingBalance } = figures;
        const totalInterestCredited = Math.round((installmentResult.totalInterest + openingResult.totalInterest) * 100) / 100;

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();
        try {
            // ES-409: lock this member+year BEFORE crediting anything, then look again whether it was closed in the
            // meantime. Two simultaneous closings both passed the check above and both credited the interest; now the
            // second waits here and is refused.
            await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`rd_year_close_${mbno}_${yearcode}`]);
            const closedMeanwhile = await queryRunner.query(
                `SELECT closed_at FROM rd_financial_year_summary WHERE mbno = $1 AND yearcode = $2`,
                [mbno, yearcode],
            );
            if (closedMeanwhile[0]?.closed_at) {
                throw new BadRequestException(`RD financial year ${yearcode} is already closed for member ${mbno}.`);
            }

            if (installmentResult.totalInterest > 0) {
                await this.balanceEvents.recordInterestCredit(
                    mbno, yearcode, installmentResult.totalInterest, 'INSTALLMENT_INTEREST_CREDIT', fyEndDate, closedBy, queryRunner,
                );
            }
            if (openingResult.totalInterest > 0) {
                await this.balanceEvents.recordInterestCredit(
                    mbno, yearcode, openingResult.totalInterest, 'OPENING_INTEREST_CREDIT', fyEndDate, closedBy, queryRunner,
                );
            }

            // Stage 6: the interest worked out above by the RD/CD engine is POSTED the way the legacy did it: one journal at
            // the year's end, DR E1026 (INTT ON COMPULSORY DEPOSIT) / CR L1004 with the member number, and the member's
            // RD/CD balance rises by the same amount. Nothing goes to A1002 or any other head.
            let interestVoucherNo: string | null = null;
            if (totalInterestCredited > 0) {
                if (!this.sequenceGenerator) throw new Error('Voucher numbering is not available.');
                interestVoucherNo = await this.sequenceGenerator.getNextVoucherNumber();
                await postRdCdInterest(queryRunner, {
                    mbno, amount: totalInterestCredited, date: toDateOnlyString(fyEndDate), voucherNo: interestVoucherNo,
                    text: `Int On Compulsory Deposit ${toDateOnlyString(fyEndDate).slice(0, 4)}`, username: closedBy,
                });
            }

            // The closing balance is the member's real RD/CD balance (RD and CD are one deposit), interest included.
            // (It used to be rebuilt from the interest timeline plus instalment rows, which are empty for migrated members.)
            const closingRows = await queryRunner.query(
                `SELECT COALESCE(compulsory_deposit, 0)::float AS bal FROM member_balances WHERE mbno::numeric = $1::numeric`,
                [mbno],
            );
            const closingBalance = Math.round(Number(closingRows?.[0]?.bal || 0) * 100) / 100;

            await queryRunner.query(
                `INSERT INTO rd_financial_year_summary (
                    mbno, yearcode, opening_balance, monthly_rd_amount,
                    total_installments_due, total_installments_paid, total_missed, arrears_cleared,
                    payment_pattern_detected, auto_eligible_full_interest,
                    authority_override, authority_override_by, authority_override_at, authority_override_reason,
                    final_eligible_full_interest, rd_installment_interest, opening_balance_interest,
                    opening_balance_interest_rate, total_interest_credited, closing_balance, closed_at, closed_by
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW(), $21
                )
                ON CONFLICT (mbno, yearcode) DO UPDATE SET
                    opening_balance = EXCLUDED.opening_balance,
                    monthly_rd_amount = EXCLUDED.monthly_rd_amount,
                    total_installments_due = EXCLUDED.total_installments_due,
                    total_installments_paid = EXCLUDED.total_installments_paid,
                    total_missed = EXCLUDED.total_missed,
                    arrears_cleared = EXCLUDED.arrears_cleared,
                    payment_pattern_detected = EXCLUDED.payment_pattern_detected,
                    auto_eligible_full_interest = EXCLUDED.auto_eligible_full_interest,
                    authority_override = EXCLUDED.authority_override,
                    authority_override_by = EXCLUDED.authority_override_by,
                    authority_override_at = EXCLUDED.authority_override_at,
                    authority_override_reason = EXCLUDED.authority_override_reason,
                    final_eligible_full_interest = EXCLUDED.final_eligible_full_interest,
                    rd_installment_interest = EXCLUDED.rd_installment_interest,
                    opening_balance_interest = EXCLUDED.opening_balance_interest,
                    opening_balance_interest_rate = EXCLUDED.opening_balance_interest_rate,
                    total_interest_credited = EXCLUDED.total_interest_credited,
                    closing_balance = EXCLUDED.closing_balance,
                    closed_at = NOW(),
                    closed_by = EXCLUDED.closed_by`,
                [
                    mbno, yearcode, openingBalance, monthlyRdAmount,
                    patternEvaluation.totalDue, patternEvaluation.totalPaidOnTime + patternEvaluation.totalPaidLate,
                    patternEvaluation.totalStillMissing, patternEvaluation.totalStillMissing === 0,
                    patternEvaluation.detectedPattern, patternEvaluation.autoEligibleFullInterest,
                    override ? true : null, override?.by ?? null, override ? new Date() : null, override?.reason ?? null,
                    finalEligible, installmentResult.totalInterest, openingResult.totalInterest,
                    rate, totalInterestCredited, closingBalance, closedBy,
                ],
            );

            // ── Roll forward: the member's actual RD money continues into
            // next year's opening balance. No arrears are carried — we never
            // touch this year's rd_installment_ledger rows here, on purpose.
            const nextYearRows = await queryRunner.query(
                `SELECT yearcode, start_date FROM yearend WHERE start_date > $1 ORDER BY start_date ASC LIMIT 1`,
                [fyEndDate],
            );
            let nextYearcode: number | null = null;
            let rolledForward = false;
            let rolloverNote: string | null = null;

            if (nextYearRows[0]) {
                nextYearcode = Number(nextYearRows[0].yearcode);
                const alreadyRolled = await queryRunner.query(
                    `SELECT id FROM rd_balance_events WHERE mbno = $1 AND yearcode = $2 AND event_type = 'OPENING' LIMIT 1`,
                    [mbno, nextYearcode],
                );
                if (alreadyRolled.length === 0) {
                    if (closingBalance > 0) {
                        await this.balanceEvents.recordOpeningBalance(
                            mbno, nextYearcode, closingBalance, new Date(nextYearRows[0].start_date), closedBy, queryRunner,
                        );
                    }
                    rolledForward = true;
                } else {
                    rolloverNote = `Next year (${nextYearcode}) already has an opening balance event for this member — not overwritten.`;
                }
            } else {
                rolloverNote = `No financial year found starting after ${fyEndDate.toISOString().slice(0, 10)} — closing balance was NOT rolled forward. Create next year first, then re-run closing for this member.`;
            }

            await queryRunner.commitTransaction();

            return {
                mbno,
                yearcode,
                openingBalance,
                monthlyRdAmount,
                totalInstallmentsDue: patternEvaluation.totalDue,
                totalInstallmentsPaid: patternEvaluation.totalPaidOnTime + patternEvaluation.totalPaidLate,
                totalMissed: patternEvaluation.totalStillMissing,
                paymentPatternDetected: patternEvaluation.detectedPattern,
                autoEligibleFullInterest: patternEvaluation.autoEligibleFullInterest,
                authorityOverride: override ? true : null,
                authorityOverrideReason: override?.reason ?? null,
                finalEligibleFullInterest: finalEligible,
                rdInstallmentInterest: installmentResult.totalInterest,
                openingBalanceInterest: openingResult.totalInterest,
                openingBalanceInterestRate: rate,
                totalInterestCredited,
                closingBalance,
                nextYearcode,
                rolledForward,
                rolloverNote,
                interestVoucherNo,
            };
        } catch (error) {
            await queryRunner.rollbackTransaction();
            throw error;
        } finally {
            await queryRunner.release();
        }
    }

    /** Bulk closing for every member with RD activity this year. One
     *  member's failure never aborts the batch — each closing runs in its
     *  own transaction (see closeMemberYear), and failures are collected for
     *  the operator to review and retry individually. */
    async closeFinancialYear(
        yearcode: number,
        closedBy: string,
        overrides?: Record<string, AuthorityOverride>,
    ): Promise<{ succeeded: MemberYearClosingResult[]; failed: Array<{ mbno: string; error: string }> }> {
        // ES-775: an unknown year is a 404 up front, not a 201 with every member failed
        const yr = await this.dataSource.query(`SELECT 1 FROM yearend WHERE yearcode = $1 LIMIT 1`, [yearcode]);
        if (!yr.length) throw new NotFoundException(`Financial Year ${yearcode} not found.`);
        await assertYearHasEnded(this.dataSource, yearcode, 'The RD/CD year closing', CLOSING_WHEN); // once, before any member is touched
        // ES-1301: one run at a time. No await between this check and the line that sets it, so two requests can not both pass.
        if (this.progress?.running) {
            const p = this.progress;
            throw new ConflictException(`The RD/CD year closing is already running (started by ${p.by}): ${p.done} of ${p.total} members done. Wait until it has finished.`);
        }
        const progress: YearClosingProgress = { yearcode, by: closedBy, total: 0, done: 0, failed: 0, running: true };
        this.progress = progress;
        const succeeded: MemberYearClosingResult[] = [];
        const failed: Array<{ mbno: string; error: string }> = [];
        try {
            const mbnos = await this.listMembersWithActivity(yearcode);
            progress.total = mbnos.length;
            for (const mbno of mbnos) {
                try {
                    // a deadlock rolled this member back completely, so the member is simply tried again
                    succeeded.push(await withDeadlockRetry(() => this.closeMemberYear(mbno, yearcode, closedBy, overrides?.[mbno])));
                } catch (error: any) {
                    this.logger.warn(`RD FY closing failed for member ${mbno}, year ${yearcode}: ${error.message}`);
                    failed.push({ mbno, error: error.message || 'Unknown error' });
                    progress.failed++;
                }
                progress.done++;
            }
        } finally {
            progress.running = false;
        }

        return { succeeded, failed };
    }

    private progress: YearClosingProgress | null = null;

    /** ES-1301: the year closing that is running, or the last one since the server started. */
    getClosingProgress(): YearClosingProgress | null {
        return this.progress ? { ...this.progress } : null;
    }
}
