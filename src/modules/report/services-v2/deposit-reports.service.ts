import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { loanHeadOpeningSql } from '../../loan/loan-opening-balance';
import { parseSafeDate } from '../../shared/utils/date-utils';

/**
 * Deposit Reports Service - Handles deposit-related reports.
 *
 * @version 2.0 - Part of backend restructuring
 * Extracted from report.service.ts for single responsibility
 */
@Injectable()
export class DepositReportsService {
    private readonly logger = new Logger(DepositReportsService.name);
    // member_master's email column does not change while running, so it is looked up once.
    private static memberEmailColumn: string | null | undefined;

    constructor(private readonly dataSource: DataSource) { }

    /**
     * Get RD statement — one row per financial year the member has RD
     * activity in, sourced from the real RD system (rd_member_config,
     * rd_balance_events, rd_installment_ledger, rd_financial_year_summary)
     * built to replace the old fdmaster/fdrdflag='R' account, which held
     * zero real member data. There is no "account number" or "maturity
     * date" here — RD is a rolling per-financial-year collection (the same
     * product as CD, sharing GL head L1004), so each row is a year's record:
     * a CLOSED year reads its frozen figures straight from
     * rd_financial_year_summary (a later rate/rule change can never alter
     * it); an OPEN year is a live snapshot computed from the current data.
     */
    async getRDStatement(dto: { memberNo?: string; fromDate?: string; toDate?: string }) {
        if (!dto.memberNo) return [];
        const mbno = dto.memberNo;
        const fromDate = dto.fromDate ? parseSafeDate(dto.fromDate) : null;
        const toDate = dto.toDate ? parseSafeDate(dto.toDate) : null;

        // Builds "AND y.end_date >= $N AND y.start_date <= $M" (overlap) against
        // whatever params array the caller is assembling, appending the
        // date values (if given) and returning both the clause and the
        // updated params array — keeps each query's own $N numbering
        // self-contained instead of trying to renumber a shared clause.
        const withDateFilter = (params: any[]): { clause: string; params: any[] } => {
            const clauses: string[] = [];
            // a financial year belongs to the period when the two OVERLAP (it ended on or after From and began on or before To);
            // comparing only its start date hid the running year as soon as From was after 1 April
            if (fromDate) { params.push(fromDate); clauses.push(`y.end_date >= $${params.length}`); }
            if (toDate) { params.push(toDate); clauses.push(`y.start_date <= $${params.length}`); }
            return { clause: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
        };

        const memberRows = await this.dataSource.query(
            `SELECT TRIM(COALESCE(f_name, '') || ' ' || COALESCE(l_name, '')) as member_name FROM member_master WHERE mbno = CASE WHEN $1 ~ '^[0-9]+$' THEN $1::numeric END LIMIT 1`,
            [mbno],
        );
        const memberName = memberRows[0]?.member_name || '';

        const closedParams: any[] = [mbno];
        const closedFilter = withDateFilter(closedParams);
        const closedYears = await this.dataSource.query(
            `SELECT
                s.yearcode, y.start_date, y.end_date,
                s.opening_balance, s.monthly_rd_amount,
                s.total_installments_due, s.total_installments_paid, s.total_missed,
                s.payment_pattern_detected, s.final_eligible_full_interest,
                s.rd_installment_interest, s.opening_balance_interest, s.total_interest_credited,
                s.closing_balance
             FROM rd_financial_year_summary s
             JOIN yearend y ON y.yearcode = s.yearcode
             WHERE s.mbno = $1 ${closedFilter.clause}
             ORDER BY y.start_date DESC`,
            closedFilter.params,
        );
        const closedYearcodes: number[] = closedYears.map((r: any) => Number(r.yearcode));

        const openParams: any[] = [mbno, closedYearcodes.length ? closedYearcodes : [0]];
        const openFilter = withDateFilter(openParams);
        const openYears = await this.dataSource.query(
            `SELECT DISTINCT y.yearcode, y.start_date, y.end_date
             FROM yearend y
             WHERE y.yearcode IN (
                 SELECT yearcode FROM rd_member_config WHERE mbno = $1
                 UNION SELECT yearcode FROM rd_balance_events WHERE mbno = $1
                 UNION SELECT yearcode FROM rd_installment_ledger WHERE mbno = $1
             )
             AND NOT (y.yearcode = ANY($2::int[]))
             ${openFilter.clause}
             ORDER BY y.start_date DESC`,
            openFilter.params,
        );

        const openRows = await Promise.all(openYears.map(async (y: any) => {
            const [balanceRow, ledgerCounts, amountRow, openingRow] = await Promise.all([
                this.dataSource.query(
                    `SELECT resulting_balance FROM rd_balance_events WHERE mbno = $1 AND yearcode = $2 ORDER BY event_date DESC, id DESC LIMIT 1`,
                    [mbno, y.yearcode],
                ),
                this.dataSource.query(
                    `SELECT COUNT(*) AS due, COUNT(*) FILTER (WHERE paid_amount >= expected_amount) AS paid,
                            COUNT(*) FILTER (WHERE paid_amount < expected_amount) AS missed
                     FROM rd_installment_ledger WHERE mbno = $1 AND yearcode = $2`,
                    [mbno, y.yearcode],
                ),
                this.dataSource.query(
                    `SELECT monthly_rd_amount FROM rd_member_config WHERE mbno = $1 AND yearcode = $2 ORDER BY effective_from_date DESC, id DESC LIMIT 1`,
                    [mbno, y.yearcode],
                ),
                this.dataSource.query(
                    `SELECT amount FROM rd_balance_events WHERE mbno = $1 AND yearcode = $2 AND event_type = 'OPENING' ORDER BY event_date ASC LIMIT 1`,
                    [mbno, y.yearcode],
                ),
            ]);
            return {
                yearcode: y.yearcode, start_date: y.start_date, end_date: y.end_date,
                opening_balance: openingRow[0]?.amount || 0,
                monthly_rd_amount: amountRow[0]?.monthly_rd_amount || 0,
                total_installments_due: Number(ledgerCounts[0]?.due || 0),
                total_installments_paid: Number(ledgerCounts[0]?.paid || 0),
                total_missed: Number(ledgerCounts[0]?.missed || 0),
                payment_pattern_detected: null,
                final_eligible_full_interest: null,
                rd_installment_interest: 0,
                opening_balance_interest: 0,
                total_interest_credited: 0,
                closing_balance: balanceRow[0]?.resulting_balance || 0,
                isOpen: true,
            };
        }));

        const allRows = [...closedYears, ...openRows].sort(
            (a: any, b: any) => new Date(b.start_date).getTime() - new Date(a.start_date).getTime(),
        );

        return allRows.map((r: any, idx: number) => ({
            key: idx.toString(),
            yearcode: r.yearcode,
            yearLabel: `${new Date(r.start_date).getFullYear()}-${new Date(r.end_date).getFullYear()}`,
            memberNo: mbno,
            memberName,
            startDate: r.start_date,
            endDate: r.end_date,
            monthlyRdAmount: parseFloat(r.monthly_rd_amount) || 0,
            openingBalance: parseFloat(r.opening_balance) || 0,
            totalInstallmentsDue: r.total_installments_due,
            totalInstallmentsPaid: r.total_installments_paid,
            totalMissed: r.total_missed,
            paymentPattern: r.payment_pattern_detected,
            finalEligibleFullInterest: r.final_eligible_full_interest,
            rdInstallmentInterest: parseFloat(r.rd_installment_interest) || 0,
            openingBalanceInterest: parseFloat(r.opening_balance_interest) || 0,
            totalInterestCredited: parseFloat(r.total_interest_credited) || 0,
            currentBalance: parseFloat(r.closing_balance) || 0,
            status: r.isOpen ? 'OPEN' : 'CLOSED',
        }));
    }

    /**
     * Get saving statement (Passbook view)
     */
    async getSavingStatement(dto: { memberNo: string; fromDate?: string; toDate?: string; headCode?: string }) {
        const { memberNo, fromDate, toDate, headCode = 'L1004' } = dto;

        // 1. Get member info
        const memberQuery = `
            SELECT
                REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
                COALESCE(mb.compulsory_deposit, 0) as cd_balance
            FROM member_master m
            LEFT JOIN member_balances mb ON m.mbno = mb.mbno
            WHERE m.mbno = $1
            LIMIT 1
        `;
        const memberResult = await this.dataSource.query(memberQuery, [memberNo]);
        if (memberResult.length === 0) return null;
        const member = memberResult[0];

        // 2. Calculate Opening Balance (Sum of all transactions before fromDate)
        let openingBalance = 0;
        if (fromDate) {
            const opBalQuery = `
                SELECT SUM(CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt::numeric ELSE -trans_amt::numeric END) as balance
                FROM ledger
                WHERE mbno = $1 AND code = $2 AND trans_date < $3
            `;
            const opBalResult = await this.dataSource.query(opBalQuery, [memberNo, headCode, parseSafeDate(fromDate)]);
            openingBalance = parseFloat(opBalResult[0]?.balance || '0');
        }
        // ES-895: the Compulsory Deposit a member carried in sits in fundsmaster.cdopbal, not as ledger rows, so
        // the CD statement opens with it (the ledger movement alone gave -22,817 for a member whose CD is 10,000).
        if (headCode === 'L1004') {
            const fm = await this.dataSource.query(
                `SELECT COALESCE(MAX(cdopbal), 0) AS cd FROM fundsmaster WHERE mbno::numeric = $1::numeric`,
                [memberNo],
            );
            openingBalance += parseFloat(fm[0]?.cd || '0');
        }

        // 3. Get transactions within date range
        let transQuery = `
            SELECT
                trans_date as date,
                trans_type as type,
                trans_amt::numeric as amount,
                narration,
                receipt_vchr_no as voucher_no
            FROM ledger
            WHERE mbno = $1 AND code = $2
        `;

        const params: any[] = [memberNo, headCode];
        if (fromDate) {
            transQuery += ` AND trans_date >= $${params.length + 1}`;
            params.push(parseSafeDate(fromDate));
        }
        if (toDate) {
            // ES-893: whole To day (postings carry a time of day)
            transQuery += ` AND trans_date < ($${params.length + 1}::date + INTERVAL '1 day')`;
            params.push(parseSafeDate(toDate));
        }

        transQuery += ` ORDER BY trans_date ASC, trans_no ASC`;
        const transactions = await this.dataSource.query(transQuery, params);

        // 4. Calculate Running Balances
        let currentBalance = openingBalance;
        const formattedTransactions = transactions.map((t: any, idx: number) => {
            // Handle both CR/DR and R/P transaction types
            const deposit = (t.type === 'CR' || t.type === 'R') ? parseFloat(t.amount) : 0;
            const withdrawal = (t.type === 'DR' || t.type === 'P') ? parseFloat(t.amount) : 0;
            currentBalance += (deposit - withdrawal);

            return {
                key: idx.toString(),
                date: t.date,
                voucherNo: t.voucher_no,
                particulars: t.narration || (deposit > 0 ? 'Deposit' : 'Withdrawal'),
                withdrawal,
                deposit,
                balance: currentBalance
            };
        });

        return {
            memberNo,
            memberName: member.member_name,
            openingBalance,
            closingBalance: currentBalance,
            currentBalance: parseFloat(member.cd_balance) || 0, // Current total balance for comparison
            transactions: formattedTransactions
        };
    }

    /**
     * Get deposit maturity report
     */
    async getDepositMaturity(dto: { fromDate: string; toDate: string; depositType?: string }) {
        const { fromDate, toDate, depositType } = dto;

        // Both dates are needed and must be real dates: an empty or bad date used to be sent to the database as NULL and
        // the report answered with an empty list, as if nothing matured.
        const from = fromDate ? parseSafeDate(fromDate) : null;
        const to = toDate ? parseSafeDate(toDate) : null;
        if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
            throw new BadRequestException('From and To must be valid dates');
        }
        if (from.getTime() > to.getTime()) throw new BadRequestException('From date cannot be after To date');
        const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

        // Real FD/RD accounts live in fdmaster (fdrdflag 'F' = FD, 'R' = RD, status 'C' = closed).
        // The fixed_deposits / recurring_deposits tables are unused demo tables.
        const flag = depositType === 'Fixed Deposit' ? 'F' : depositType === 'Recurring Deposit' ? 'R' : null;
        if (depositType && depositType !== 'ALL' && !flag) throw new BadRequestException('Deposit type must be Fixed Deposit, Recurring Deposit or ALL');
        const params: any[] = [iso(from), iso(to)];
        let flagClause = '';
        if (flag) {
            params.push(flag);
            flagClause = ` AND f.fdrdflag = $3`;
        }

        // The maturity date is a date without a time: it is compared by day, so a deposit maturing on the To date is listed
        // (a timestamp compared with a midnight To date dropped it).
        const result = await this.dataSource.query(`
      SELECT
        f.account_number as account_no,
        f.mbno as member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.prefix, '') || ' ' || COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        CASE WHEN f.fdrdflag = 'R' THEN 'Recurring Deposit' ELSE 'Fixed Deposit' END as deposit_type,
        CAST(f.fdamount AS numeric) as amount,
        f.depdate as deposit_date,
        f.matdate as due_date,
        CAST(f.rate AS numeric) as interest_rate,
        CAST(f.matamount AS numeric) as maturity_amount
      FROM fdmaster f
      LEFT JOIN member_master m ON m.mbno = f.mbno
      WHERE f.matdate IS NOT NULL
        AND f.matdate::date >= $1::date AND f.matdate::date <= $2::date
        AND COALESCE(f.status, '') <> 'C'${flagClause}
      ORDER BY f.matdate ASC, f.account_number ASC
    `, params);

        return result.map((r: any, idx: number) => ({
            key: idx.toString(),
            accountNo: r.account_no,
            memberNo: r.member_no,
            memberName: r.member_name,
            depositType: r.deposit_type,
            amount: parseFloat(r.amount) || 0,
            depositDate: r.deposit_date,
            dueDate: r.due_date,
            interestRate: parseFloat(r.interest_rate) || 0,
            maturityAmount: parseFloat(r.maturity_amount) || 0
        }));
    }

    /**
     * Get share certificate
     */
    async getShareCertificate(dto: { memberNo: string; certificateNo?: string }) {
        const memberNo = String(dto?.memberNo ?? '').trim();
        if (!/^\d+$/.test(memberNo)) throw new BadRequestException('Member number must be a number');

        const query = `
      SELECT
        m.mbno as member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        m.present_address as address,
        m.memb_date as membership_date,
        d.name as office_name,
        -- the share balance is what the member carried in (fundsmaster) plus the movement on the share head; the fundsmaster
        -- shareamt column is not kept up to date and printed 0 for members who hold shares
        COALESCE((SELECT MAX(shareopbal) FROM fundsmaster WHERE mbno = m.mbno), 0)
          + COALESCE((SELECT SUM(CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt WHEN trans_type IN ('DR', 'P') THEN -trans_amt ELSE 0 END)
                        FROM ledger WHERE mbno = m.mbno AND code = 'L1001'), 0) as share_balance
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      WHERE m.mbno = $1::numeric
      LIMIT 1
    `;

        const result = await this.dataSource.query(query, [memberNo]);

        // an unknown member is a 404, not an empty 200 the window cannot tell from a blank certificate
        if (result.length === 0) throw new NotFoundException(`Member ${memberNo} not found`);

        const r = result[0];
        return {
            memberNo: r.member_no,
            memberName: r.member_name,
            address: r.address || 'Address not available',
            membershipDate: r.membership_date,
            officeName: r.office_name || 'Not specified',
            shareBalance: parseFloat(r.share_balance) || 0
        };
    }

    /**
     * Get recurring details — a per-financial-year RD summary for a member,
     * same real data as getRDStatement() above (there is no separate
     * "recurring_deposits" account table anymore; that table held zero real
     * member data and was removed). Kept as its own method since the
     * frontend's Recurring Details screen has its own distinct print
     * layout, but it is not a separate query.
     */
    async getRecurringDetails(dto: { memberNo: string }) {
        return this.getRDStatement({ memberNo: dto.memberNo });
    }

    /**
     * Get lien account information
     */
    async getLienAccountInformation() {
        // Reads the RD locks placed for Loan Against RD loans (rd_lien). The old
        // fdrdlienmaster table is account-number based and has never held a row in
        // either the old or the new system; its columns never matched this query,
        // so the report errored before this rewrite. Only ACTIVE locks are listed —
        // a released lock means the loan is closed and the RD is free again.
        const query = `
      SELECT
        l.mbno AS member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') AS member_name,
        m.present_address AS address,
        l.loancaseno AS loan_case_no,
        l.lien_amount,
        l.rd_holdings_at_lien,
        l.placed_at AS lien_from_date,
        lm.loan_amt AS loan_amount,
        lm.balance AS loan_balance,
        lm.payment_date AS loan_date
      FROM rd_lien l
      LEFT JOIN member_master m ON CAST(m.mbno AS text) = CAST(l.mbno AS text)
      LEFT JOIN loan_master lm
             ON CAST(lm.loancaseno AS text) = l.loancaseno
            AND CAST(lm.mbno AS text) = CAST(l.mbno AS text)
            AND lm.loantype = 'ELN'
      WHERE l.status = 'ACTIVE'
      ORDER BY l.placed_at DESC, l.id DESC
    `;

        const results = await this.dataSource.query(query);

        return results.map((r: any, idx: number) => ({
            key: idx.toString(),
            memberNo: r.member_no,
            memberName: r.member_name,
            address: r.address || 'Address not available',
            loanCaseNo: r.loan_case_no,
            lienAmount: parseFloat(r.lien_amount) || 0,
            lienFromDate: r.lien_from_date,
            accountDetails: {
                accountType: 'Recurring Deposit (RD)',
                accountAmount: parseFloat(r.rd_holdings_at_lien) || 0,
            },
            loanDetails: {
                loanAmount: parseFloat(r.loan_amount) || 0,
                loanBalance: parseFloat(r.loan_balance) || 0,
                loanDate: r.loan_date,
                loanType: 'Loan Against RD',
            },
        }));
    }

    /**
     * Get passbook printing data.
     * Tracking from bank_passbook; transactions from ledger (pivoted by acc_type).
     *
     * Deposit columns: SHR→Share, CD→Compulsory Deposit, MD1→FRS-1, MD2→FRS-2
     * Loan columns:    RLN→Regular Loan, ALN→Emergency Loan
     */
    async getPassBookPrinting(dto: {
        memberNo: string;
        accountType?: string;
        fromDate?: string;
        toDate?: string;
    }) {
        const mbno = (dto.memberNo || '').trim();

        // 1. Member info
        // Email is optional: only select it when the member_master table actually has
        // an email column (name comes from this whitelist lookup, never from input).
        if (DepositReportsService.memberEmailColumn === undefined) {
            DepositReportsService.memberEmailColumn = (await this.dataSource.query(`
                SELECT column_name FROM information_schema.columns
                WHERE table_name = 'member_master' AND column_name IN ('email','email_id')
                ORDER BY column_name LIMIT 1
            `))[0]?.column_name ?? null;
        }
        const emailCol = DepositReportsService.memberEmailColumn;
        const memberRes = await this.dataSource.query(`
            SELECT CAST(mbno AS text) AS "memberNo",
              TRIM(COALESCE(f_name,'')||' '||COALESCE(m_name,'')||' '||COALESCE(l_name,'')) AS "memberName",
              present_address AS "address",
              memb_date AS "membershipDate",
              pfno AS "pfNo",
              dob AS "dob",
              date_of_appt AS "joiningDate",
              COALESCE(date_of_retirement, dor) AS "retirementDate",
              desig AS "designation",
              dept_name AS "department",
              frs_no AS "frsNo",
              phoneno AS "contactNo",
              nominee_name AS "nomineeName",
              ${emailCol ? `${emailCol} AS "email"` : `NULL AS "email"`}
            FROM member_master WHERE mbno = CASE WHEN $1 ~ '^[0-9]+$' THEN $1::numeric END
        `, [mbno]);
        const memberDetails = memberRes[0] || { memberNo: mbno, memberName: '', address: '', membershipDate: null, pfNo: '' };

        // 2. Print-tracking (bank_passbook.account_number = ledger.mbno)
        const tracking = await this.dataSource.query(`
            SELECT TRIM(account_number) AS "accountNumber",
              accounttype AS "accountType",
              tr_date AS "trDate",
              CAST(ledgerid AS bigint) AS "ledgerId",
              lastlineno AS "lastLineNo",
              row_id AS "rowId",
              printedon AS "printedOn",
              to_jsonb(bank_passbook) -> 'printed_ledger_ids' AS "printedIds" -- null before the ES-1312 migration
            FROM bank_passbook
            WHERE TRIM(account_number) = $1
            ORDER BY accounttype
        `, [mbno]);

        const depositTracking = tracking.find((t: any) => t.accountType === 'D') || null;
        const loanTracking    = tracking.find((t: any) => t.accountType === 'L') || null;

        const lastDepositId = Number(depositTracking?.ledgerId ?? 0);
        const lastLoanId    = Number(loanTracking?.ledgerId ?? 0);
        // ES-1312: rows already printed above the "printed up to here" number (rows print in date order, not in ledger order)
        const printedDepositIds: number[] = depositTracking?.printedIds ?? [];
        const printedLoanIds: number[] = loanTracking?.printedIds ?? [];
        for (const t of tracking) delete t.printedIds;

        // 3. Pivoted deposit transactions
        // BUG FIX: this filtered on acc_type IN ('SHR','CD','MD','MD1','MD2'),
        // but live-confirmed every real CD/FRS-1/FRS-2 row in this database has
        // acc_type='JV' (the generic journal-transfer marker used by Demand
        // Recovery posting) — none of the semantic acc_type values this query
        // expects exist anywhere. The deposit half of this report has never
        // shown a single real transaction. Switched to the head-code mapping
        // already established and proven correct elsewhere this session
        // (getMemberColumnarLedger): L1001=Share, L1004=Compulsory Deposit,
        // L1002=FRS-1, L1045=FRS-2. (The old query's "MD" acc_type had no
        // identifiable corresponding code and is dropped rather than guessed.)
        // SHR→Share, CD→Compulsory Deposit (FD cols), MD1→FRS-1, MD2→FRS-2
        const depositRows = await this.dataSource.query(`
            SELECT
              trans_date AS "transDate",
              receipt_vchr_no AS "vchrNo",
              COALESCE(SUM(CASE WHEN code='L1001' AND trans_type IN ('DR','P') THEN trans_amt END), 0) AS "SH_Dr_Amt",
              COALESCE(SUM(CASE WHEN code='L1001' AND trans_type IN ('CR','R') THEN trans_amt END), 0) AS "SH_Cr_Amt",
              COALESCE(SUM(CASE WHEN code='L1004' AND trans_type IN ('DR','P') THEN trans_amt END), 0) AS "FD_Dr_Amt",
              COALESCE(SUM(CASE WHEN code='L1004' AND trans_type IN ('CR','R') THEN trans_amt END), 0) AS "FD_Cr_Amt",
              COALESCE(SUM(CASE WHEN code='L1002' AND trans_type IN ('DR','P')  THEN trans_amt END), 0) AS "FRS_Dr_Amt",
              COALESCE(SUM(CASE WHEN code='L1002' AND trans_type IN ('CR','R')  THEN trans_amt END), 0) AS "FRS_Cr_Amt",
              COALESCE(SUM(CASE WHEN code='L1045' AND trans_type IN ('CR','R')  THEN trans_amt END), 0) AS "FRS_Cr_Amt1",
              COALESCE(SUM(CASE WHEN code='L1045' AND trans_type IN ('DR','P')  THEN trans_amt END), 0) AS "FRS_Dr_Amt1",
              MAX(ledgerid) AS "maxLedgerId",
              ARRAY_AGG(ledgerid) AS "ledgerIds"
            FROM ledger
            WHERE mbno = CASE WHEN $1 ~ '^[0-9]+$' THEN $1::numeric END
              AND ledgerid > $2 AND ledgerid <> ALL($3::int[])
              AND code IN ('L1001','L1004','L1002','L1045')
            GROUP BY trans_date, receipt_vchr_no
            ORDER BY trans_date, MAX(ledgerid)
        `, [mbno, lastDepositId, printedDepositIds]);

        // 4. Pivoted loan transactions (acc_type: RLN, ALN, ELN)
        const loanRows = await this.dataSource.query(`
            SELECT
              trans_date AS "transDate",
              receipt_vchr_no AS "vchrNo",
              COALESCE(SUM(CASE WHEN acc_type='RLN' AND trans_type IN ('DR','P')         THEN trans_amt END), 0) AS "RLN_Dr_Amt",
              COALESCE(SUM(CASE WHEN acc_type='RLN' AND trans_type IN ('CR','R')         THEN trans_amt END), 0) AS "RLN_Cr_Amt",
              -- the printed Emergency Loan columns carry ALN and Loan Against RD (ELN) together; ELN is also given on its own
              COALESCE(SUM(CASE WHEN acc_type IN ('ALN','ELN') AND trans_type IN ('DR','P') THEN trans_amt END), 0) AS "ALN_Dr_Amt",
              COALESCE(SUM(CASE WHEN acc_type IN ('ALN','ELN') AND trans_type IN ('CR','R') THEN trans_amt END), 0) AS "ALN_Cr_Amt",
              COALESCE(SUM(CASE WHEN acc_type='ALN' AND trans_type IN ('DR','P') THEN trans_amt END), 0) AS "ALN_Only_Dr_Amt",
              COALESCE(SUM(CASE WHEN acc_type='ALN' AND trans_type IN ('CR','R') THEN trans_amt END), 0) AS "ALN_Only_Cr_Amt",
              COALESCE(SUM(CASE WHEN acc_type='ELN' AND trans_type IN ('DR','P') THEN trans_amt END), 0) AS "ELN_Dr_Amt",
              COALESCE(SUM(CASE WHEN acc_type='ELN' AND trans_type IN ('CR','R') THEN trans_amt END), 0) AS "ELN_Cr_Amt",
              MAX(ledgerid) AS "maxLedgerId",
              ARRAY_AGG(ledgerid) AS "ledgerIds"
            FROM ledger
            WHERE mbno = CASE WHEN $1 ~ '^[0-9]+$' THEN $1::numeric END
              AND ledgerid > $2 AND ledgerid <> ALL($3::int[])
              AND acc_type IN ('RLN','ALN','ELN')
            GROUP BY trans_date, receipt_vchr_no
            ORDER BY trans_date, MAX(ledgerid)
        `, [mbno, lastLoanId, printedLoanIds]);

        // ES-976: the ledger pl_balance column is not maintained by postings (0 on most rows), so every printed balance is a
        // running sum: opening (carried-in balance + everything before the unprinted lines) + the lines themselves.
        const mbnoNum = "(CASE WHEN $1 ~ '^[0-9]+$' THEN $1::numeric END)";
        const [fundsOpen] = await this.dataSource.query(`
            SELECT COALESCE(MAX(shareopbal), 0) AS sh, COALESCE(MAX(cdopbal), 0) AS cd,
                   COALESCE(MAX(mdopbal), 0) AS frs, COALESCE(MAX(md1_opbal), 0) AS frs2
              FROM fundsmaster WHERE mbno::numeric = ${mbnoNum}`, [mbno]);
        const [priorDep] = await this.dataSource.query(`
            SELECT COALESCE(SUM(CASE WHEN code='L1001' THEN CASE WHEN trans_type IN ('CR','R') THEN trans_amt ELSE -trans_amt END END), 0) AS sh,
                   COALESCE(SUM(CASE WHEN code='L1004' THEN CASE WHEN trans_type IN ('CR','R') THEN trans_amt ELSE -trans_amt END END), 0) AS cd,
                   COALESCE(SUM(CASE WHEN code='L1002' THEN CASE WHEN trans_type IN ('CR','R') THEN trans_amt ELSE -trans_amt END END), 0) AS frs,
                   COALESCE(SUM(CASE WHEN code='L1045' THEN CASE WHEN trans_type IN ('CR','R') THEN trans_amt ELSE -trans_amt END END), 0) AS frs2
              FROM ledger
             WHERE mbno = ${mbnoNum} AND (ledgerid <= $2 OR ledgerid = ANY($3::int[]))
               AND code IN ('L1001','L1004','L1002','L1045')`, [mbno, lastDepositId, printedDepositIds]);
        const num = (v: any) => Number(v) || 0;
        const r2 = (v: number) => Math.round(v * 100) / 100;
        let sh = num(fundsOpen?.sh) + num(priorDep?.sh);
        let cd = num(fundsOpen?.cd) + num(priorDep?.cd);
        let frs = num(fundsOpen?.frs) + num(priorDep?.frs);
        let frs2 = num(fundsOpen?.frs2) + num(priorDep?.frs2);
        for (const r of depositRows) {
            sh += num(r.SH_Cr_Amt) - num(r.SH_Dr_Amt);
            cd += num(r.FD_Cr_Amt) - num(r.FD_Dr_Amt);
            frs += num(r.FRS_Cr_Amt) - num(r.FRS_Dr_Amt);
            frs2 += num(r.FRS_Cr_Amt1) - num(r.FRS_Dr_Amt1);
            r.SH_Bal_Amt = r2(sh); r.FD_Bal_Amt = r2(cd); r.FRS_Bal_Amt = r2(frs); r.FRS_Bal_Amt1 = r2(frs2);
        }
        // loans: opening carried in (loan_master.openbalance, one per loan type) + earlier ledger movement (DR adds, CR reduces)
        const [loanOpen] = await this.dataSource.query(`
            SELECT ${loanHeadOpeningSql(mbnoNum, 'true')} AS rln, ${loanHeadOpeningSql(mbnoNum, 'false')} AS aln`, [mbno]);
        const [priorLoan] = await this.dataSource.query(`
            SELECT COALESCE(SUM(CASE WHEN acc_type='RLN' THEN CASE WHEN trans_type IN ('DR','P') THEN trans_amt ELSE -trans_amt END END), 0) AS rln,
                   COALESCE(SUM(CASE WHEN acc_type='ALN' THEN CASE WHEN trans_type IN ('DR','P') THEN trans_amt ELSE -trans_amt END END), 0) AS aln,
                   COALESCE(SUM(CASE WHEN acc_type='ELN' THEN CASE WHEN trans_type IN ('DR','P') THEN trans_amt ELSE -trans_amt END END), 0) AS eln
              FROM ledger
             WHERE mbno = ${mbnoNum} AND (ledgerid <= $2 OR ledgerid = ANY($3::int[]))
               AND acc_type IN ('RLN','ALN','ELN')`, [mbno, lastLoanId, printedLoanIds]);
        let rln = num(loanOpen?.rln) + num(priorLoan?.rln);
        let aln = num(loanOpen?.aln) + num(priorLoan?.aln);
        let eln = num(priorLoan?.eln);
        for (const r of loanRows) {
            rln += num(r.RLN_Dr_Amt) - num(r.RLN_Cr_Amt);
            aln += num(r.ALN_Only_Dr_Amt) - num(r.ALN_Only_Cr_Amt);
            eln += num(r.ELN_Dr_Amt) - num(r.ELN_Cr_Amt);
            r.RLN_Bal_Amt = r2(rln); r.ELN_Bal_Amt = r2(eln);
            r.ALN_Bal_Amt = r2(aln + eln); // the printed Emergency Loan balance = ALN + ELN outstanding
        }

        return {
            memberDetails,
            depositTracking,
            loanTracking,
            allTracking: tracking,
            depositRows,
            loanRows,
            totalDepositRows: depositRows.length,
            totalLoanRows: loanRows.length,
        };
    }

    /**
     * Reset passbook print tracking — set ledgerid=0 so everything re-prints.
     * Upserts: bank_passbook starts out with no row at all for a member+type
     * until something is printed, and a plain UPDATE against a nonexistent
     * row silently touches nothing (confirmed live — see updatePassbookTracking).
     * tr_date is NOT NULL in the schema, so a reset leaves it untouched on an
     * existing row (it still reflects the last real print) and only seeds it
     * with NOW() when the row has to be created.
     */
    async resetPassbookPrinting(memberNo: string, accountType?: string) {
        const mbno = memberNo.trim();
        const types = accountType ? [accountType] : ['D', 'L'];
        const keepsRows = await this.passbookKeepsPrintedRows(this.dataSource); // ES-1312
        for (const type of types) {
            await this.dataSource.query(`
                INSERT INTO bank_passbook (account_number, accounttype, tr_date, ledgerid, lastlineno)
                VALUES ($1, $2, NOW(), 0, 0)
                ON CONFLICT (account_number, accounttype) DO UPDATE
                SET ledgerid = 0, lastlineno = 0${keepsRows ? `, printed_ledger_ids = '{}'` : ''}
            `, [mbno, type]);
        }
        this.logger.log(`Passbook printing reset for member ${mbno}${accountType ? ` (type ${accountType})` : ''}`);
        return { success: true, message: 'Passbook printing reset successfully' };
    }

    /** Whether the ES-1312 column exists (the migration may not have been run on this database yet). */
    private async passbookKeepsPrintedRows(runner: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<boolean> {
        const found = await runner.query(`
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'bank_passbook' AND column_name = 'printed_ledger_ids'`);
        return found.length > 0;
    }

    /**
     * Update bank_passbook tracking after a successful print.
     * Upserts for the same reason as resetPassbookPrinting: the table has no
     * row until the first print, so this must be able to create it.
     *
     * lastLineNo is the line reached on the page (ES-1311). ledgerIds are the ledger rows that were just printed (ES-1312): rows
     * print in date order, so one ledger number cannot say what is printed after a stopped print. "ledgerid" stays the number up
     * to which everything is printed; printed rows above it are kept in printed_ledger_ids. An app that does not send ledgerIds
     * is recorded by lastLedgerId as before, but the number never moves back.
     */
    async updatePassbookTracking(memberNo: string, accountType: string, lastLedgerId: number, lastLineNo: number, ledgerIds?: number[]) {
        const mbno = memberNo.trim();
        if (!ledgerIds?.length) {
            await this.dataSource.query(`
                INSERT INTO bank_passbook (account_number, accounttype, tr_date, ledgerid, lastlineno, printedon)
                VALUES ($1, $2, NOW(), $3, $4, NOW())
                ON CONFLICT (account_number, accounttype) DO UPDATE
                SET ledgerid = GREATEST(bank_passbook.ledgerid, EXCLUDED.ledgerid), lastlineno = EXCLUDED.lastlineno,
                    tr_date = NOW(), printedon = NOW()
            `, [mbno, accountType, lastLedgerId, lastLineNo]);
            this.logger.log(`Passbook printed for member ${mbno} type ${accountType}: up to ledger ${lastLedgerId}, line ${lastLineNo}`);
            return { success: true };
        }

        const rowsOfBook = accountType === 'L' ? `acc_type IN ('RLN','ALN','ELN')` : `code IN ('L1001','L1004','L1002','L1045')`;
        await this.dataSource.transaction(async (tx) => {
            const [row] = await tx.query(`
                SELECT ledgerid AS "ledgerId", to_jsonb(bank_passbook) -> 'printed_ledger_ids' AS "printedIds"
                  FROM bank_passbook WHERE account_number = $1 AND accounttype = $2 FOR UPDATE`, [mbno, accountType]);
            const before = Number(row?.ledgerId ?? 0);
            // only rows that really belong to this passbook count as printed
            const own = await tx.query(`
                SELECT ledgerid AS id FROM ledger WHERE mbno = $1::numeric AND ${rowsOfBook} AND ledgerid = ANY($2::int[])`, [mbno, ledgerIds]);
            const printed: number[] = [...new Set<number>([...(row?.printedIds ?? []), ...own.map((r: any) => r.id)].map(Number))];
            const highest = printed.reduce((max, id) => Math.max(max, id), before);

            const keepsRows = await this.passbookKeepsPrintedRows(tx);
            let upTo = highest;
            if (keepsRows) {
                const [open] = await tx.query(`
                    SELECT MIN(ledgerid) AS id FROM ledger
                     WHERE mbno = $1::numeric AND ${rowsOfBook} AND ledgerid > $2 AND ledgerid <> ALL($3::int[])`, [mbno, before, printed]);
                if (open?.id != null) upTo = Math.min(highest, Number(open.id) - 1);
            }
            const above = printed.filter((id) => id > upTo);

            await tx.query(`
                INSERT INTO bank_passbook (account_number, accounttype, tr_date, ledgerid, lastlineno, printedon${keepsRows ? ', printed_ledger_ids' : ''})
                VALUES ($1, $2, NOW(), $3, $4, NOW()${keepsRows ? ', $5::int[]' : ''})
                ON CONFLICT (account_number, accounttype) DO UPDATE
                SET ledgerid = EXCLUDED.ledgerid, lastlineno = EXCLUDED.lastlineno,
                    tr_date = NOW(), printedon = NOW()${keepsRows ? ', printed_ledger_ids = EXCLUDED.printed_ledger_ids' : ''}
            `, [mbno, accountType, upTo, lastLineNo, ...(keepsRows ? [above] : [])]);
            this.logger.log(`Passbook printed for member ${mbno} type ${accountType}: up to ledger ${upTo}, ${above.length} printed row(s) above it, line ${lastLineNo}`);
        });
        return { success: true };
    }
}
