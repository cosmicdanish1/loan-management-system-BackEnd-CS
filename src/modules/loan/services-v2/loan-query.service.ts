import { BadRequestException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { loanHeadOpeningSql } from '../loan-opening-balance';
import { DataSource } from 'typeorm';
import { CalculationService } from '../../utility/services/calculation.service';
import { installmentDueMonth } from './loan-rb-schedule.util';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { assertOneMember, assertOneOpenLoanType } from './loan-case-pick';
import { logCaught } from '../../../common/logging/log-caught';
import { buildInstalmentPlan } from './emi-chart-rows.util';

/**
 * Loan Query Service - Handles loan searches and detail queries.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from loan.service.ts for single responsibility
 */
@Injectable()
export class LoanQueryService {
    private readonly logger = new Logger('LoanQueryService');

    constructor(
        private readonly dataSource: DataSource,
        private readonly calculationService: CalculationService,
    ) { }

    /**
     * Get member loan details from loan_master table (active/disbursed loans)
     */
    async getMemberLoanFromMaster(loanCaseNo: string, memberNo?: string, loantype?: string) {
        // ES-391: loan case numbers are not unique across members (e.g. case 1667 exists for 3 members), so a case
        // number alone can answer with someone else's loan. Pass the member to pick the right row; without one, an
        // ambiguous case number is not guessed (null).
        try {
            const query = `
        SELECT 
          lm.*,
          REGEXP_REPLACE(TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.m_name, '') || ' ' || COALESCE(mm.l_name, '')), '\\s+', ' ', 'g') as member_name,
          mm.officeno,
          COALESCE(d.name, 'Unknown Office') as office_name
        FROM loan_master lm
        JOIN member_master mm ON lm.mbno = mm.mbno
        LEFT JOIN division_master d ON mm.officeno = d.officeno AND mm.wingno = d.wingno
        WHERE lm.loancaseno = $1
          AND ($2::numeric IS NULL OR lm.mbno = $2::numeric)
          AND ($3::text IS NULL OR lm.loantype = $3::text)
        ORDER BY (lm.balance > 0) DESC, lm.balance DESC, lm.loantype
      `;

            const result = await this.dataSource.query(query, [loanCaseNo, memberNo ?? null, loantype || null]);
            assertOneOpenLoanType(result, loanCaseNo, memberNo, loantype); // ES-945

            assertOneMember(result, loanCaseNo, memberNo); // ES-906
            if (result.length === 0) {
                return null;
            }

            const loan = result[0];
            return {
                loanCaseNo: loan.loancaseno,
                memberNo: loan.mbno,
                memberName: loan.member_name,
                officeNo: loan.officeno,
                officeName: loan.office_name,
                loanType: loan.loantype,
                loanAmount: loan.loan_amt,
                balance: loan.balance,
                interestRate: loan.int_rate,
                noOfInstallments: loan.no_of_instal,
                emiAmount: loan.emi_amt,
                disbursementDate: loan.disburse_date,
                status: 'ACTIVE'
            };
        } catch (error) {
            logCaught(this.logger, `Error getting loan from master`, error);
            throw error;
        }
    }

    /**
     * Get member loan details from loan_pending table (pending/applied loans)
     */
    async getMemberLoanFromPending(loanCaseNo: string, memberNo?: string) {
        try {
            const query = `
        SELECT 
          lp.*,
          REGEXP_REPLACE(TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.m_name, '') || ' ' || COALESCE(mm.l_name, '')), '\\s+', ' ', 'g') as member_name,
          mm.officeno,
          COALESCE(d.name, 'Unknown Office') as office_name
        FROM loan_pending lp
        JOIN member_master mm ON lp.mbno = mm.mbno
        LEFT JOIN division_master d ON mm.officeno = d.officeno AND mm.wingno = d.wingno
        WHERE lp.loancaseno = $1
          AND ($2::numeric IS NULL OR lp.mbno = $2::numeric)
      `;

            const result = await this.dataSource.query(query, [loanCaseNo, memberNo ?? null]);

            assertOneMember(result, loanCaseNo, memberNo); // ES-906
            if (result.length === 0) {
                return null;
            }

            const loan = result[0];
            return {
                loanCaseNo: loan.loancaseno,
                memberNo: loan.mbno,
                memberName: loan.member_name,
                officeNo: loan.officeno,
                officeName: loan.office_name,
                loanType: loan.loantype,
                appliedAmount: loan.applied_amt,
                sanctionedAmount: loan.sanctioned_amt,
                applicationDate: loan.app_date,
                sanctionDate: loan.sanctioned_date,
                noOfInstallments: loan.no_of_instal,
                purpose: loan.purpose,
                sanctioned: loan.flg_sanctioned === 'Y',
                paid: loan.flg_paid === 'Y',
                surety1: loan.g1mbno,
                surety2: loan.g2mbno,
                status: loan.flg_paid === 'Y' ? 'DISBURSED' : loan.flg_sanctioned === 'Y' ? 'SANCTIONED' : 'PENDING'
            };
        } catch (error) {
            logCaught(this.logger, `Error getting loan from pending`, error);
            throw error;
        }
    }

    /**
     * Get all loans for a member from loan_master
     */
    async getMemberLoansFromMaster(memberNo: string) {
        try {
            const query = `
        SELECT DISTINCT ON (lm.loancaseno, lm.loantype)
          lm.loancaseno,
          lm.loantype,
          lm.loan_amt::numeric as loan_amt,
          CASE WHEN schedule.effective_date IS NOT NULL THEN GREATEST(0,
            schedule.opening_principal::numeric - COALESCE((
              SELECT SUM(own.principal_amount)
              FROM loan_repayment_ledger own
              WHERE own.mbno = lm.mbno
                AND own.loancaseno::text = lm.loancaseno::text
                AND own.loantype = lm.loantype
                AND own.payment_date >= schedule.effective_date
                AND own.payment_date <= CURRENT_DATE
                AND own.is_payroll_lag_credit = false
            ), 0) - COALESCE((
              SELECT SUM(lagp.principal_amount)
              FROM loan_repayment_ledger lagp
              WHERE lagp.mbno = lm.mbno
                AND lagp.loancaseno::text = lm.loancaseno::text
                AND lagp.loantype = lm.loantype
                AND lagp.payment_date >= schedule.effective_date
                AND lagp.payment_date <= CURRENT_DATE
                AND lagp.is_payroll_lag_credit = true
            ), 0)
          ) WHEN EXISTS (
            SELECT 1 FROM loan_repayment_ledger lag
            WHERE lag.mbno = lm.mbno
              AND lag.loancaseno::text = lm.loancaseno::text
              AND lag.loantype = lm.loantype
              AND lag.is_payroll_lag_credit = true
          ) THEN GREATEST(0, lm.loan_amt::numeric - COALESCE((
            SELECT SUM(own.principal_amount)
            FROM loan_repayment_ledger own
            WHERE own.mbno = lm.mbno
              AND own.loancaseno::text = lm.loancaseno::text
              AND own.loantype = lm.loantype
              AND own.is_payroll_lag_credit = false
          ), 0) - COALESCE((
            SELECT SUM(lagp.principal_amount)
            FROM loan_repayment_ledger lagp
            WHERE lagp.mbno = lm.mbno
              AND lagp.loancaseno::text = lm.loancaseno::text
              AND lagp.loantype = lm.loantype
              AND lagp.payment_date >= lm.payment_date
              AND lagp.is_payroll_lag_credit = true
          ), 0)) ELSE lm.balance::numeric END as balance,
          lm.rate,
          lm.no_of_instal,
          lm.instal_amt,
          lm.payment_date,
          lm.consolidated_into_loancaseno
        FROM loan_master lm
        LEFT JOIN LATERAL (
          SELECT sv.effective_date, sv.opening_principal
          FROM loan_schedule_versions sv
          WHERE sv.mbno = lm.mbno
            AND sv.loantype = lm.loantype
            AND sv.loancaseno::text = lm.loancaseno::text
            AND sv.effective_date <= CURRENT_DATE
          ORDER BY sv.effective_date DESC, sv.version_no DESC
          LIMIT 1
        ) schedule ON TRUE
        WHERE lm.mbno = $1
        ORDER BY lm.loancaseno DESC, lm.loantype
      `;

            const result = await this.dataSource.query(query, [memberNo]);

            // What the member's own loan account in the ledger says is owed (same account the Member Ledger shows).
            // A case the loan record still lists as open while the ledger says the account is repaid is flagged, so
            // nobody quotes or collects a closure on a loan that is already paid.
            const ledgerOwed = async (isRegular: boolean): Promise<number> => {
                const r = await this.dataSource.query(
                    `SELECT COALESCE(${loanHeadOpeningSql('$1::numeric', '$3::boolean')}, 0)
                          + COALESCE((SELECT SUM(CASE WHEN trans_type IN ('DR','P') THEN trans_amt WHEN trans_type IN ('CR','R') THEN -trans_amt ELSE 0 END)
                                        FROM ledger WHERE mbno = $1 AND code = $2), 0) AS owed`,
                    [memberNo, isRegular ? 'A1002' : 'A1047', isRegular],
                );
                return parseFloat(r[0]?.owed) || 0;
            };
            const ledgerByClass = { RLN: await ledgerOwed(true), OTHER: await ledgerOwed(false) };

            // Field names match the LoanStatement report screen's ActiveLoan
            // interface (Frontend/.../LoanStatement/hooks/useLoanStatement.ts),
            // which reads snake_case keys straight off the raw loan_master row.
            // consolidatedIntoLoancaseno lets the UI show WHY an old case's
            // balance is 0 (merged into a newer case) instead of it looking
            // like an unexplained anomaly — was written by passTransaction()'s
            // consolidation branch but never surfaced past the database until
            // now (see pass-transaction.service.ts's consolidation logic).
            return result.map((loan: any) => ({
                loancaseno: loan.loancaseno,
                loantype: loan.loantype,
                loan_amt: parseFloat(loan.loan_amt) || 0,
                balance: parseFloat(loan.balance) || 0,
                no_of_instal: loan.no_of_instal,
                instal_amt: parseFloat(loan.instal_amt) || 0,
                // ES-539: the date the loan was actually taken (disbursed) and its rate, shown in Loan Early Closure.
                loan_date: loan.payment_date ? new Date(loan.payment_date).toLocaleDateString('en-CA') : null,
                rate: loan.rate !== null && loan.rate !== undefined ? parseFloat(loan.rate) || 0 : null,
                consolidatedIntoLoancaseno: loan.consolidated_into_loancaseno || null,
                ledgerBalance: Math.round((loan.loantype === 'RLN' ? ledgerByClass.RLN : ledgerByClass.OTHER) * 100) / 100,
                ledgerShowsRepaid: (parseFloat(loan.balance) || 0) > 0
                    && (loan.loantype === 'RLN' ? ledgerByClass.RLN : ledgerByClass.OTHER) <= 100,
            }));
        } catch (error) {
            logCaught(this.logger, `Error getting member loans from master`, error);
            return [];
        }
    }

    /**
     * ES-504: the three figures the Loan Application "Financial Summary" shows for a member — share balance, regular
     * loan balance and emergency loan balance. Same member_balances columns the eligibility check and the Loan
     * Position panel read, so the screen agrees with what the system uses to approve a loan. A member with no
     * member_balances row has nothing yet: zeros, not an error.
     */
    async getMemberBalancesSummary(memberNo: string) {
        const mbno = Number(memberNo);
        if (!Number.isFinite(mbno)) throw new BadRequestException('Member number must be a number.');
        const rows = await this.dataSource.query(
            `SELECT COALESCE(shares, 0)::float8 AS share_balance,
                    COALESCE(regularloan, 0)::float8 AS regular_loan_bal,
                    COALESCE(emergency_loan_balance, 0)::float8 AS emergency_loan_bal
               FROM member_balances WHERE mbno = $1::numeric LIMIT 1`,
            [mbno],
        );
        const r = rows[0];
        // ES-880: loans held only in loan_master (Loan Entry, migrated cases) must count too, so the figure used for the
        // exposure limit is never lower than what loan_master holds; the higher of the two is used (no double count).
        const lm = await this.dataSource.query(
            `SELECT COALESCE(SUM(balance) FILTER (WHERE UPPER(TRIM(loantype)) = 'RLN'), 0)::float8 AS rln,
                    COALESCE(SUM(balance) FILTER (WHERE UPPER(TRIM(loantype)) = 'ALN'), 0)::float8 AS aln
               FROM loan_master WHERE mbno = $1::numeric AND balance > 0`,
            [mbno],
        );
        return {
            memberNo: String(memberNo),
            shareBalance: r ? Number(r.share_balance) : 0,
            regularLoanBal: Math.max(r ? Number(r.regular_loan_bal) : 0, Number(lm[0]?.rln) || 0),
            emergencyLoanBal: Math.max(r ? Number(r.emergency_loan_bal) : 0, Number(lm[0]?.aln) || 0),
        };
    }

    /**
     * Get all pending loans for a member from loan_pending
     */
    async getMemberLoansFromPending(memberNo: string) {
        try {
            const query = `
        SELECT DISTINCT ON (loancaseno)
          loancaseno,
          loantype,
          applied_amt,
          sanctioned_amt,
          app_date,
          sanctioned_date,
          no_of_instal,
          purpose,
          flg_sanctioned,
          flg_paid,
          g1mbno,
          g2mbno
        FROM loan_pending
        WHERE mbno = $1
        ORDER BY loancaseno DESC
      `;

            const result = await this.dataSource.query(query, [memberNo]);

            return result.map((loan: any) => ({
                loanCaseNo: loan.loancaseno,
                loanType: loan.loantype,
                appliedAmount: loan.applied_amt,
                sanctionedAmount: loan.sanctioned_amt,
                applicationDate: loan.app_date,
                sanctionDate: loan.sanctioned_date,
                noOfInstallments: loan.no_of_instal,
                purpose: loan.purpose,
                sanctioned: loan.flg_sanctioned === 'Y',
                paid: loan.flg_paid === 'Y',
                surety1: loan.g1mbno,
                surety2: loan.g2mbno,
                status: loan.flg_paid === 'Y' ? 'DISBURSED' : loan.flg_sanctioned === 'Y' ? 'SANCTIONED' : 'PENDING'
            }));
        } catch (error) {
            logCaught(this.logger, `Error getting member loans from pending`, error);
            return [];
        }
    }

    /**
     * Search loans across both loan_master and loan_pending
     */
    async searchMemberLoans(query: {
        memberNumber?: string;
        loanCaseNo?: string;
        loanType?: string;
        status?: 'active' | 'pending' | 'all';
    }) {
        // ES-903: every value is a bound parameter (it used to be pasted into the SQL text), bad input is a 400,
        // and a database failure is no longer shown as "no loans".
        const status = query.status ?? 'all';
        if (!['active', 'pending', 'all'].includes(status)) throw new BadRequestException('status must be active, pending or all');
        const memberNumber = String(query.memberNumber ?? '').trim();
        if (memberNumber && !/^\d{1,18}$/.test(memberNumber)) throw new BadRequestException('Member number must be digits only');
        const loanCaseNo = String(query.loanCaseNo ?? '').trim();
        if (loanCaseNo && !/^\d{1,18}$/.test(loanCaseNo)) throw new BadRequestException('Loan case number must be digits only');
        const loanType = String(query.loanType ?? '').trim().toUpperCase();
        if (loanType && !/^[A-Z0-9]{1,10}$/.test(loanType)) throw new BadRequestException('Loan type is not valid');

        const build = (alias: string) => {
            const params: any[] = [];
            const where: string[] = [];
            if (memberNumber) { params.push(memberNumber); where.push(`${alias}.mbno = $${params.length}::numeric`); }
            if (loanCaseNo) { params.push(loanCaseNo); where.push(`${alias}.loancaseno::text LIKE '%' || $${params.length} || '%'`); }
            if (loanType) { params.push(loanType); where.push(`${alias}.loantype = $${params.length}`); }
            return { clause: where.length ? 'AND ' + where.join(' AND ') : '', params };
        };

        const results: any[] = [];

        if (status === 'active' || status === 'all') {
            const m = build('lm');
            const masterResults = await this.dataSource.query(`
          SELECT
            lm.loancaseno,
            lm.mbno,
            lm.loantype,
            lm.loan_amt::numeric as loan_amt,
            lm.balance::numeric as balance,
            'ACTIVE' as status,
            TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.l_name, '')) as member_name
          FROM loan_master lm
          JOIN member_master mm ON lm.mbno = mm.mbno
          WHERE 1=1 ${m.clause}
          ORDER BY lm.loancaseno DESC
          LIMIT 100
        `, m.params);
            results.push(...masterResults.map((r: any) => ({ ...r, source: 'loan_master' })));
        }

        if (status === 'pending' || status === 'all') {
            const p = build('lp');
            const pendingResults = await this.dataSource.query(`
          SELECT
            lp.loancaseno,
            lp.mbno,
            lp.loantype,
            lp.applied_amt as loan_amt,
            lp.sanctioned_amt as balance,
            CASE
              WHEN lp.flg_paid = 'Y' THEN 'DISBURSED'
              WHEN lp.flg_sanctioned = 'Y' THEN 'SANCTIONED'
              ELSE 'PENDING'
            END as status,
            TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.l_name, '')) as member_name
          FROM loan_pending lp
          JOIN member_master mm ON lp.mbno = mm.mbno
          WHERE 1=1 ${p.clause}
          ORDER BY lp.loancaseno DESC
          LIMIT 100
        `, p.params);
            results.push(...pendingResults.map((r: any) => ({ ...r, source: 'loan_pending' })));
        }

        return results;
    }

    /**
     * Get EMI schedule from loan_master with payment status from demand_master
     */
    /**
     * `scope` (optional, used by the member mobile app): loan case numbers are NOT unique across members (4,000+ numbers are shared),
     * so without a scope this picks an arbitrary one of them. With a scope the loan of exactly that member / type is used.
     */
    async getEmiScheduleFromMaster(loanCaseNo: string, scope?: { mbno?: string; loantype?: string }) {
        try {
            // Get loan details from loan_master
            const loanQuery = `
                SELECT 
                    lm.*,
                    REGEXP_REPLACE(TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.m_name, '') || ' ' || COALESCE(mm.l_name, '')), '\\s+', ' ', 'g') as member_name,
                    mm.officeno,
                    mm.basic_pay,
                    mm.dept_name
                FROM loan_master lm
                JOIN member_master mm ON lm.mbno = mm.mbno
                WHERE lm.loancaseno = $1
                  AND ($2::numeric IS NULL OR lm.mbno = $2::numeric)
                  AND ($3::text IS NULL OR lm.loantype = $3::text)
                ORDER BY (lm.balance > 0) DESC, lm.balance DESC, lm.loantype
            `;

            const loanResult = await this.dataSource.query(loanQuery, [loanCaseNo, scope?.mbno ?? null, scope?.loantype || null]);
            assertOneMember(loanResult, loanCaseNo, scope?.mbno); // ES-906
            assertOneOpenLoanType(loanResult, loanCaseNo, scope?.mbno, scope?.loantype); // ES-945

            if (loanResult.length === 0) {
                throw new NotFoundException(`Loan case ${loanCaseNo} not found in loan_master`);
            }

            const loanMaster = loanResult[0];

            // ES-744: "overdue" is judged on the Day-End working date, like the penalty and repayment figures, not on the server clock
            const workDay = (await getWorkingDateText(this.dataSource).catch(() => null)) || systemDateText();
            const asOfDay = new Date(`${String(workDay).slice(0, 10)}T00:00:00`);

            // Use the due-month frozen with this loan's active agreement when
            // available. This is the source used by repayment/closure status;
            // older loans without a schedule version retain the legacy chart.
            const scheduleRows = await this.dataSource.query(
                `SELECT first_due_month, opening_principal, monthly_principal, installment_count, monthly_installment
                 FROM loan_schedule_versions
                 WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3
                   AND effective_date <= CURRENT_DATE
                 ORDER BY effective_date DESC, version_no DESC
                 LIMIT 1`,
                [loanMaster.mbno, loanMaster.loantype, String(loanMaster.loancaseno)],
            );
            const savedFirstDueMonth = scheduleRows[0]?.first_due_month
                ? new Date(scheduleRows[0].first_due_month)
                : null;
            const version = scheduleRows[0] ?? null;

            // ES-483: payroll demand rows alone cannot say whether THIS loan's installments were paid
            // (a repaid or re-agreed loan has no demand rows left, so every month read "Overdue").
            // Principal actually paid on this loan's own ledger (member + type + case, never the
            // payroll-lag credit of a predecessor) is matched against the scheduled principal.
            const paidRows = await this.dataSource.query(
                `SELECT COALESCE(SUM(principal_amount), 0) AS principal_paid
                 FROM loan_repayment_ledger
                 WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3
                   AND is_payroll_lag_credit = false
                   AND ($4::date IS NULL OR payment_date >= $4::date)`,
                [loanMaster.mbno, loanMaster.loantype, String(loanMaster.loancaseno),
                 savedFirstDueMonth ? new Date(savedFirstDueMonth.getFullYear(), savedFirstDueMonth.getMonth(), 1) : null],
            );
            let principalPool = parseFloat(paidRows[0]?.principal_paid) || 0;
            const loanIsClosed = !!loanMaster.consolidated_into_loancaseno
                || (parseFloat(loanMaster.balance) <= 0.005 && principalPool > 0);

            // The instalments as the society bills them: equal principal, the loan's own interest (see emi-chart-rows.util).
            const startDate = new Date(loanMaster.payment_date);
            const loanAmtNow = version ? parseFloat(String(version.opening_principal)) || parseFloat(loanMaster.loan_amt) : parseFloat(loanMaster.loan_amt);
            const installments = version ? parseInt(String(version.installment_count), 10) || parseInt(loanMaster.no_of_instal, 10) : parseInt(loanMaster.no_of_instal, 10);
            const instalAmtNow = version ? parseFloat(String(version.monthly_installment)) || parseFloat(loanMaster.instal_amt) || 0 : parseFloat(loanMaster.instal_amt) || 0;
            let rbInterestByNo: Map<number, number> | null = null;
            if (!version) {
                const rb = await this.dataSource.query(
                    `SELECT installment_no, rb_interest FROM loan_rb_schedule WHERE mbno = $1 AND loantype = $2 AND loancaseno::text = $3`,
                    [loanMaster.mbno, loanMaster.loantype, String(loanMaster.loancaseno)],
                );
                if (Array.isArray(rb) && rb.length) rbInterestByNo = new Map(rb.map((r: any) => [Number(r.installment_no), parseFloat(r.rb_interest) || 0]));
            }
            const plan = buildInstalmentPlan({
                loanAmt: loanAmtNow, n: installments, instalAmt: instalAmtNow,
                monthlyPrincipal: version ? parseFloat(String(version.monthly_principal)) : null,
                hasVersion: !!version, rbInterestByNo,
            });
            const schedule = [];

            for (const row of plan) {
                const month = row.no;
                const interestAmount = row.interest;
                const principalAmount = row.principal;
                const emiAmount = row.emi;
                const balance = row.closing;

                // Use the frozen first due month when available, matching
                // repayment and early-closure status. Otherwise keep the legacy
                // chart's installment-one-month-after-disbursement behavior.
                const dueDate = savedFirstDueMonth
                    ? installmentDueMonth(savedFirstDueMonth, month)
                    : new Date(startDate);
                if (!savedFirstDueMonth) dueDate.setMonth(dueDate.getMonth() + month);
                // Due date's DAY is the loan's configured grace day, not the
                // disbursement day — due date and grace period are the same
                // concept in this cooperative's model (see getInstallmentStatus's
                // matching comment), clamped to that month's real length.
                const graceDayOfMonth = parseInt(loanMaster.gracedays, 10) || 0;
                const realDaysInDueMonth = new Date(dueDate.getFullYear(), dueDate.getMonth() + 1, 0).getDate();
                dueDate.setDate(Math.max(1, Math.min(graceDayOfMonth, realDaysInDueMonth)));

                // Determine payment status
                // ES-784: a demand row only says money was demanded, not paid; status comes from this loan's own repayments only.
                let status = 'Pending';

                // The loan's own payments settle installments oldest first.
                if (status !== 'Paid' && principalPool >= principalAmount - 0.5) {
                    principalPool -= principalAmount;
                    status = 'Paid';
                }

                if (status !== 'Paid' && loanIsClosed) {
                    // Repaid early or closed into a new agreement: nothing is owed on it any more.
                    status = 'Closed';
                } else if (status === 'Pending' && dueDate < asOfDay) {
                    // If due date is past and status is pending, mark as overdue
                    status = 'Overdue';
                }

                schedule.push({
                    month,
                    // Local Y-M-D, not .toISOString().split('T')[0] — that
                    // converts to UTC first, which on a server running ahead
                    // of UTC (IST) shifts a local midnight back a calendar
                    // day (e.g. "the 1st" displaying as "the 30th/31st of
                    // the previous month").
                    dueDate: `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}-${String(dueDate.getDate()).padStart(2, '0')}`,
                    emiAmount,
                    principalAmount,
                    interestAmount,
                    balance: Math.max(0, balance),
                    status,
                });
            }

            // Calculate summary statistics
            const paidInstallments = schedule.filter(item => item.status === 'Paid').length;
            const pendingInstallments = schedule.filter(item => item.status === 'Pending').length;
            const overdueInstallments = schedule.filter(item => item.status === 'Overdue').length;

            const totalPaid = schedule
                .filter(item => item.status === 'Paid')
                .reduce((sum, item) => sum + item.emiAmount, 0);

            const totalInterestPaid = schedule
                .filter(item => item.status === 'Paid')
                .reduce((sum, item) => sum + item.interestAmount, 0);

            const totalPrincipalPaid = schedule
                .filter(item => item.status === 'Paid')
                .reduce((sum, item) => sum + item.principalAmount, 0);

            const totalLoanAmount = loanAmtNow;
            const remainingBalance = totalLoanAmount - totalPrincipalPaid;
            const completionPercentage = (paidInstallments / installments) * 100;

            return {
                loanDetails: {
                    loanCaseNo: loanMaster.loancaseno,
                    memberNumber: loanMaster.mbno,
                    memberName: loanMaster.member_name,
                    loanType: loanMaster.loantype,
                    loanAmount: totalLoanAmount,
                    rate: parseFloat(loanMaster.rate),
                    noOfInstallments: installments,
                    installmentAmount: parseFloat(loanMaster.instal_amt),
                    balance: parseFloat(loanMaster.balance),
                    purpose: loanMaster.purpose || 'Personal Use',
                    paymentDate: loanMaster.payment_date,
                    officeName: `${loanMaster.officeno}-${loanMaster.dept_name || 'N/A'}`,
                    basicPay: parseFloat(loanMaster.basic_pay || 0),
                },
                schedule,
                summary: {
                    paidInstallments,
                    pendingInstallments,
                    overdueInstallments,
                    totalPaid: Math.round(totalPaid * 100) / 100,
                    totalInterestPaid: Math.round(totalInterestPaid * 100) / 100,
                    totalPrincipalPaid: Math.round(totalPrincipalPaid * 100) / 100,
                    remainingBalance: Math.round(remainingBalance * 100) / 100,
                    completionPercentage: Math.round(completionPercentage * 100) / 100,
                },
            };
        } catch (error) {
            logCaught(this.logger, `Error generating EMI schedule from master`, error);
            throw error;
        }
    }

    /**
     * Calculate EMI for given parameters
     */
    async calculateEMI(principal: number, annualRate: number, tenureMonths: number) {
        const v = this.validateEmiInputs(principal, annualRate, tenureMonths);
        return this.calculationService.calculateEMI(v.principal, v.annualRate, v.tenureMonths);
    }

    /**
     * Calculator input check: numbers only, principal > 0, rate 0-100 %, whole tenure 1-600 months.
     * The raw body used to reach the maths unchecked, giving HTTP 500 for negative/zero/null input and a 201 with
     * null values for text, missing fields or a 100,000-month tenure. (ES-265)
     */
    private validateEmiInputs(principal: unknown, annualRate: unknown, tenureMonths: unknown) {
        const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
        const p = num(principal), r = num(annualRate), t = num(tenureMonths);
        if (!Number.isFinite(p) || p <= 0 || p > 1_000_000_000) {
            throw new BadRequestException('principal must be a number greater than 0 (up to 1,000,000,000).');
        }
        if (!Number.isFinite(r) || r < 0 || r > 100) {
            throw new BadRequestException('annualRate must be a number from 0 to 100.');
        }
        if (!Number.isInteger(t) || t < 1 || t > 600) {
            throw new BadRequestException('tenureMonths must be a whole number from 1 to 600.');
        }
        return { principal: p, annualRate: r, tenureMonths: t };
    }

    /**
     * Generate amortization schedule
     */
    async generateAmortizationSchedule(principal: number, annualRate: number, tenureMonths: number, startDate?: Date) {
        const v = this.validateEmiInputs(principal, annualRate, tenureMonths);
        return this.calculationService.generateAmortizationSchedule(
            v.principal,
            v.annualRate,
            v.tenureMonths,
            startDate || new Date()
        );
    }

    /**
     * Full multi-hop consolidation chain for any case in it — walks forward
     * via consolidated_into_loancaseno to find the currently-active head, then
     * backward to collect every absorbed predecessor, in chronological order.
     * Built for the Consolidation Chain Explorer screen: shows an operator or
     * auditor the whole "old balance + new loan = combined" history in one
     * place instead of one hop at a time (which the Early Closure screen's
     * Consolidation History panel already covers for a single link).
     */
    async getConsolidationChain(loancaseno: string, mbno: string, loantype: string) {
        // ES-985: a chain can end in a loan of another type (an ALN folded into a Loan Against RD), so links are followed by
        // member + case number only; the loan type is a preference for the starting case, and every link reports its own type.
        const rowOf = async (caseNo: string, preferType?: string) => {
            const rows = await this.dataSource.query(
                `SELECT loancaseno, loantype, loan_amt, balance, payment_date, consolidated_into_loancaseno
                 FROM loan_master WHERE mbno = $1 AND loancaseno::text = $2
                 ORDER BY (loantype = $3) DESC NULLS LAST, loantype`,
                [mbno, String(caseNo), preferType ?? ''],
            );
            return rows[0];
        };

        // Walk forward to the head (the currently open/active end of the chain).
        let headCaseNo = loancaseno;
        let headRow = await rowOf(headCaseNo, loantype);
        for (let hops = 0; hops < 100; hops++) { // hard cap — a real chain is never this long, just a runaway-loop guard
            const next = headRow?.consolidated_into_loancaseno;
            if (!next) break;
            const nextRow = await rowOf(String(next), headRow.loantype);
            headCaseNo = String(next);
            if (!nextRow) break;
            headRow = nextRow;
        }

        // Walk backward from the head, collecting every real predecessor.
        const chainCaseNos: string[] = [headCaseNo];
        let cursor = headCaseNo;
        for (let hops = 0; hops < 100; hops++) {
            const row = await this.dataSource.query(
                `SELECT loancaseno FROM loan_master WHERE mbno = $1 AND consolidated_into_loancaseno::text = $2 AND loancaseno::text <> $2 ORDER BY payment_date, loancaseno`,
                [mbno, cursor],
            );
            // ES-854: every absorbed predecessor is listed (two old cases folded into one new case used to collapse to one)
            const preds = row.map((r: any) => String(r.loancaseno)).filter((c: string) => !chainCaseNos.includes(c));
            if (preds.length === 0) break;
            chainCaseNos.unshift(...preds);
            cursor = preds[0];
        }

        const links = [];
        for (const caseNo of chainCaseNos) {
            const lm = await rowOf(caseNo, caseNo === headCaseNo ? headRow?.loantype : loantype);
            if (!lm) continue;
            const isClosed = !!lm.consolidated_into_loancaseno;

            // The closure-record row bulk_ledger_replay.ts inserts when a case is
            // folded into its successor — its payment_amount is exactly what this
            // case contributed to the combined balance at the moment of closure.
            const closureRow = isClosed
                ? await this.dataSource.query(
                    `SELECT payment_date, payment_amount FROM loan_repayment_ledger
                     WHERE mbno = $1 AND loancaseno = $2
                       AND (narration = 'Legacy consolidation replay: closed, folded into successor case'
                            OR narration LIKE 'Consolidated into loan case%') -- ES-854: the closure row written by Pass
                     ORDER BY payment_date DESC LIMIT 1`,
                    [mbno, caseNo],
                )
                : [];

            links.push({
                loancaseno: lm.loancaseno,
                loantype: lm.loantype,
                loanAmt: parseFloat(lm.loan_amt) || 0,
                currentBalance: parseFloat(lm.balance) || 0,
                disbursementDate: lm.payment_date,
                isActive: !isClosed && (parseFloat(lm.balance) || 0) > 0, // ES-854: a fully repaid head is not active
                closedIntoLoancaseno: lm.consolidated_into_loancaseno || null,
                closedDate: closureRow[0]?.payment_date || null,
                contributedAtClosure: closureRow[0] ? parseFloat(closureRow[0].payment_amount) || 0 : null,
            });
        }

        return { mbno, loantype, chainLength: links.length, links };
    }
}
