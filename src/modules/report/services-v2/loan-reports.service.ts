import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isRealDate } from './ledger-types';
import { DataSource } from 'typeorm';
import { parseSafeDate } from '../../shared/utils/date-utils';
import { runAsJob } from '../../../common/logging/job-context';
import { LoanRepaymentService } from '../../loan/services-v2/loan-repayment.service';

/**
 * Loan Reports Service - Handles loan-focused reports.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from report.service.ts for single responsibility
 */
@Injectable()
export class LoanReportsService implements OnModuleInit, OnModuleDestroy {
  // The overdue test runs the loan due/penalty engine for every candidate loan, so one computed list is
  // reused for a short while (the screen asks for a page, then for everything, in quick succession).
  // Several lists (by minimum balance / loan type) are kept. A list younger than FRESH is served as is; an older one is
  // still served at once (up to STALE_MAX) while one background run refreshes it, so the Dashboard widget never waits
  // for the ~15 s calculation after the first run of the day; simultaneous requests share one run.
  private defaulterCache = new Map<string, { at: number; rows: any[]; unresolved: number }>();
  private defaulterRuns = new Map<string, Promise<{ rows: any[]; unresolved: number }>>();
  private static readonly DEFAULTER_FRESH_MS = 5 * 60_000;
  private static readonly DEFAULTER_STALE_MAX_MS = 6 * 60 * 60_000;

  constructor(
    private readonly dataSource: DataSource,
    private readonly repayment: LoanRepaymentService,
  ) { }

  // ES-616: the first call of the day (or after a restart) used to run the whole 15-40 s calculation while the Dashboard
  // waited, and the Dashboard gave up after 30 s. The default list (no minimum balance, all loan types) is now calculated
  // in the background shortly after start and again every few minutes, so it is always ready.
  private warmTimer?: NodeJS.Timeout;
  private warmInterval?: NodeJS.Timeout;
  private readonly warmLogger = new Logger('DefaulterWarmUp');

  onModuleInit() {
    this.warmTimer = setTimeout(() => void runAsJob('defaulter-warmup', () => this.warmDefaulters()), 20_000);
    this.warmInterval = setInterval(() => void runAsJob('defaulter-warmup', () => this.warmDefaulters()), Math.max(5, Number(process.env.DEFAULTER_WARMUP_MINUTES) || 10) * 60_000);
    this.warmTimer.unref?.();
    this.warmInterval.unref?.();
  }

  onModuleDestroy() {
    if (this.warmTimer) clearTimeout(this.warmTimer);
    if (this.warmInterval) clearInterval(this.warmInterval);
  }

  /** Recalculates the default defaulter list unless a run is already going; never throws. */
  private async warmDefaulters(): Promise<void> {
    try {
      const key = `0||${new Date().toDateString()}`;
      // ES-1176: a run takes 100 s or more; when the list is still fresh there is nothing to refresh
      const cached = this.defaulterCache.get(key);
      if (cached && Date.now() - cached.at < LoanReportsService.DEFAULTER_FRESH_MS) return;
      let run = this.defaulterRuns.get(key);
      if (!run) {
        run = this.runDefaulters(key, 0, undefined).finally(() => this.defaulterRuns.delete(key));
        this.defaulterRuns.set(key, run);
      }
      const started = Date.now();
      await run;
      this.warmLogger.log(`Defaulter list ready (${Date.now() - started} ms)`);
    } catch (err: any) {
      this.warmLogger.warn(`Defaulter warm-up failed: ${err?.message}`);
    }
  }

  /**
   * Defaulter list (ES-184).
   *
   * A defaulter is a loan that has at least one unpaid installment past its due month, or past the grace day
   * inside it. The unpaid installments and the penal due come from the same engine the Loan Repayment screen
   * uses, so the list and the screen always agree (penal due is 0 while the tiered-penalty rule is off). Rows carry the oldest overdue age (monthsOverdue) and the
   * total penal due; they are ordered by months overdue, then balance, then case no (stable between pages).
   * Loans below the minimum balance, or whose installments are all paid / still inside grace, are not listed.
   */
  async getDefaulterList(dto: { minBalance?: number; loanType?: string; limit?: number; offset?: number }) {
    const minBalance = Number(dto.minBalance) || 0;
    if (minBalance < 0) throw new BadRequestException('minBalance cannot be negative'); // ES-949
    const { limit, offset } = dto;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new BadRequestException('limit must be a whole number');
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) throw new BadRequestException('offset must be a whole number');

    // ES-949: one calculation for everybody (cached), the balance / loan-type filters are applied to it in memory
    const all = await this.computeDefaulters(0, undefined);
    const unresolved = all.unresolved;
    const rows = all.rows.filter((r: any) => r.balance > minBalance && (!dto.loanType || r.loanType === dto.loanType));
    const totalCount = rows.length;
    const start = offset || 0;
    const page = limit !== undefined ? rows.slice(start, start + limit) : rows.slice(start);

    return {
      metadata: {
        totalCount,
        limit: limit ?? totalCount,
        offset: start,
        // Loans sharing a case number with another loan are not checked: the due engine finds a loan by case no
        // only, so it could read the wrong one. They are counted here so the screen can say so.
        unresolvedLoans: unresolved,
      },
      data: page.map((d: any, idx: number) => ({ ...d, key: (start + idx).toString() })),
    };
  }

  /**
   * Whole months an installment is past its due month; 0 = inside its due month but past the grace day;
   * -1 = not overdue (still before the grace day, or not yet due).
   */
  private static monthsPastDue(dueDate: string, asOf: Date, graceDay: number): number {
    const [y, m] = dueDate.split('-').map(Number);
    if (!y || !m) return -1;
    const months = (asOf.getFullYear() - y) * 12 + (asOf.getMonth() + 1 - m);
    if (months > 0) return months;
    if (months < 0) return -1;
    const lastDay = new Date(y, m, 0).getDate();
    return asOf.getDate() > Math.min(graceDay, lastDay) ? 0 : -1;
  }

  private async computeDefaulters(minBalance: number, loanType?: string): Promise<{ rows: any[]; unresolved: number }> {
    const key = `${minBalance}|${loanType ?? ''}|${new Date().toDateString()}`;
    const cached = this.defaulterCache.get(key);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < LoanReportsService.DEFAULTER_FRESH_MS) return { rows: cached.rows, unresolved: cached.unresolved };
    // one run per key at a time; callers wait for it only when there is nothing recent to show
    let run = this.defaulterRuns.get(key);
    if (!run) {
      run = this.runDefaulters(key, minBalance, loanType).finally(() => this.defaulterRuns.delete(key));
      this.defaulterRuns.set(key, run);
    }
    if (cached && age < LoanReportsService.DEFAULTER_STALE_MAX_MS) { run.catch(() => undefined); return { rows: cached.rows, unresolved: cached.unresolved }; }
    return run;
  }

  private async runDefaulters(key: string, minBalance: number, loanType?: string): Promise<{ rows: any[]; unresolved: number }> {
    const params: any[] = [minBalance];
    let where = '';
    if (loanType) { where = ' AND loan.loantype = $2'; params.push(loanType); }
    const candidates: any[] = await this.dataSource.query(
      `SELECT loan.mbno AS member_no,
              member.f_name || ' ' || COALESCE(member.l_name, '') AS member_name,
              d.name AS office_name,
              loan.loantype AS loan_type,
              loan.loancaseno::text AS loan_case_no,
              CAST(loan.loan_amt AS numeric) AS loan_amount,
              CAST(loan.balance AS numeric) AS balance,
              loan.no_of_instal AS installments,
              (SELECT MAX(r.payment_date) FROM loan_repayment_ledger r
                WHERE r.mbno = loan.mbno AND r.loancaseno::text = loan.loancaseno::text) AS last_payment_date, -- ES-978: last repayment, not the disbursement date
              loan.gracedays AS grace_days,
              (SELECT COUNT(*) FROM loan_master x WHERE x.loancaseno = loan.loancaseno) AS case_loans,
              (SELECT working_date::date::text FROM getworkingdate WHERE dayend_flag = 'N' ORDER BY working_date ASC LIMIT 1) AS working_day -- ES-1007
         FROM loan_master loan
         LEFT JOIN member_master member ON member.mbno = loan.mbno
         LEFT JOIN division_master d ON member.officeno = d.officeno AND member.wingno = d.wingno
        WHERE CAST(loan.balance AS numeric) > $1 ${where}`,
      params,
    );

    // ES-1007: "today" is the Day-End working date, not the PC clock (the PC clock is only the fallback before Day-End is set up)
    const workingDay: string | null = candidates[0]?.working_day ?? null;
    const asOf = workingDay ? new Date(`${workingDay}T00:00:00`) : new Date();
    const result: any[] = [];
    let unresolved = 0;
    // ES-1040: nobody waits for a refresh while an earlier list can be shown, so it runs gently; at 8 it took most of the server's
    // database connections for half a minute, every few minutes, and slowed Pass and the yearly preview
    const CONCURRENCY = this.defaulterCache.has(key) ? 2 : 8;
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        const c = candidates[next++];
        let status: any;
        try {
          status = await this.repayment.getDueStatus(c.loan_case_no, asOf, { mbno: c.member_no, loantype: c.loan_type }); // ES-935: member + type, so shared case numbers are checked too
        } catch {
          continue; // a loan whose schedule cannot be read is not guessed at
        }
        // Overdue by date, not by the penal tier: the tier stays 0 while the tiered-penalty rule is switched off,
        // which would hide loans that are years behind. Past its due month, or past the grace day inside it.
        const grace = parseInt(c.grace_days, 10) || 0;
        const overdue = (status.unpaidInstallments || [])
          .map((u: any) => ({ ...u, months: LoanReportsService.monthsPastDue(String(u.dueDate), asOf, grace) }))
          .filter((u: any) => u.months >= 0);
        if (overdue.length === 0) continue;
        result.push({
          memberNo: c.member_no,
          memberName: c.member_name?.trim() || '',
          officeName: c.office_name,
          loanType: c.loan_type,
          loanCaseNo: c.loan_case_no,
          loanAmount: parseFloat(c.loan_amount) || 0,
          balance: parseFloat(c.balance) || 0,
          installments: c.installments,
          lastPaymentDate: c.last_payment_date,
          monthsOverdue: Math.max(...overdue.map((u: any) => u.months)),
          unpaidInstallments: overdue.length,
          penalDue: Math.round(overdue.reduce((s: number, u: any) => s + (Number(u.penalDue) || 0), 0) * 100) / 100,
        });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    result.sort((a, b) =>
      b.monthsOverdue - a.monthsOverdue || b.balance - a.balance || String(a.loanCaseNo).localeCompare(String(b.loanCaseNo)));
    // keep only today's lists (the key carries the date) so the map cannot grow
    for (const k of this.defaulterCache.keys()) if (!k.endsWith(new Date().toDateString())) this.defaulterCache.delete(k);
    this.defaulterCache.set(key, { at: Date.now(), rows: result, unresolved });
    return { rows: result, unresolved };
  }

  /**
   * Get newly disbursed loans
   */
  async getNewLoanDisbursed(dto: { fromDate: string; toDate: string; loanType?: string; memberNo?: string | number; limit?: number; offset?: number }) {
    const { fromDate, toDate, loanType, limit, offset } = dto;

    // The dates went to the database sliced to 10 characters without any check (ES-303 / ES-370)
    if (!isRealDate(fromDate) || !isRealDate(toDate)) {
      throw new BadRequestException('fromDate and toDate must be real dates (YYYY-MM-DD)');
    }
    if (String(fromDate).slice(0, 10) > String(toDate).slice(0, 10)) {
      throw new BadRequestException('fromDate cannot be after toDate');
    }

    const baseQuery = `
      FROM loan_master loan
      LEFT JOIN member_master m ON m.mbno = loan.mbno
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      WHERE loan.payment_date::date >= $1::date AND loan.payment_date::date <= $2::date
    `;

    const params: any[] = [String(fromDate).slice(0, 10), String(toDate).slice(0, 10)];
    let whereClause = '';

    if (loanType) {
      whereClause += ` AND loan.loantype = $${params.length + 1}`;
      params.push(loanType);
    }

    // ES-950: the Member No filter the window sends was ignored
    if (dto.memberNo !== undefined && dto.memberNo !== null && String(dto.memberNo).trim() !== '') {
      if (!/^\d{1,18}$/.test(String(dto.memberNo).trim())) throw new BadRequestException('memberNo must be a member number');
      whereClause += ` AND loan.mbno::numeric = $${params.length + 1}::numeric`;
      params.push(String(dto.memberNo).trim());
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT 
        loan.mbno as member_no,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        d.name as office_name,
        loan.loantype as loan_type,
        loan.loancaseno as loan_case_no,
        CAST(loan.loan_amt AS numeric) as loan_amount,
        loan.payment_date as disbursement_date,
        loan.no_of_instal as installments,
        CAST(loan.instal_amt AS numeric) as installment_amount,
        loan.rate as interest_rate
      ${baseQuery} ${whereClause}
      ORDER BY loan.payment_date DESC
    `;

    const queryParams = [...params];
    if (limit !== undefined) {
      query += ` LIMIT $${queryParams.length + 1}`;
      queryParams.push(limit);
    }

    if (offset !== undefined) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(offset);
    }

    const result = await this.dataSource.query(query, queryParams);

    return {
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((l: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: l.member_no,
        memberName: l.member_name,
        officeName: l.office_name,
        loanType: l.loan_type,
        loanCaseNo: l.loan_case_no,
        loanAmount: parseFloat(l.loan_amount) || 0,
        disbursementDate: l.disbursement_date,
        installments: l.installments,
        // ES-710: the instalment amount was never sent, so the window printed NaN in the Install amt column
        installmentAmount: parseFloat(l.installment_amount) || 0,
        interestRate: l.interest_rate
      }))
    };
  }

  /**
   * Get member loan ledger
   */
  async getMemberLoanLedger(dto: { memberNo: string; loanCaseNo?: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
    const { memberNo, loanCaseNo, fromDate, toDate, limit, offset } = dto;

    // Get member info
    const memberQuery = `
      SELECT 
        TRIM(COALESCE(f_name, '') || ' ' || COALESCE(l_name, '')) as member_name
      FROM member_master WHERE mbno = $1
    `;
    const memberResult = await this.dataSource.query(memberQuery, [memberNo]);
    const memberName = memberResult[0]?.member_name || 'Unknown';

    // A selected loan case must be reported from the loan repayment ledger.
    // The generic ledger stores the full EMI as one CR amount, so using it for
    // a running loan balance incorrectly reduces principal by interest too.
    if (loanCaseNo) {
      const loanRows = await this.dataSource.query(`
        SELECT loancaseno, loantype, CAST(loan_amt AS numeric) AS loan_amt,
               payment_date,
               CAST(balance AS numeric) AS current_balance, -- ES-977: the loan's real balance; tagged receipts are counted by it
               no_of_instal, CAST(instal_amt AS numeric) AS instal_amt,
               CAST(rate AS numeric) AS rate
        FROM loan_master
        WHERE CAST(mbno AS text) = $1 AND CAST(loancaseno AS text) = $2
      `, [memberNo, loanCaseNo]);

      if (!loanRows.length) {
        return {
          metadata: { totalCount: 0, limit: limit || 0, offset: offset || 0 },
          memberNo, memberName, loanCaseNo, transactions: [],
          openingBalance: 0, closingBalance: 0,
        };
      }

      const loan = loanRows[0];
      const start = fromDate ? parseSafeDate(fromDate) : new Date('1900-01-01');
      const end = toDate ? new Date(new Date(parseSafeDate(toDate)).setHours(23, 59, 59, 999)) : new Date('2999-12-31'); // ES-932: the To date includes that whole day
      const loanAmount = Number(loan.loan_amt) || 0;

      const payments = await this.dataSource.query(`
        SELECT payment_date AS date, payment_amount, principal_amount,
               interest_amount, penal_amount, receipt_no, narration, is_payroll_lag_credit
        FROM loan_repayment_ledger
        WHERE CAST(mbno AS text) = $1
          AND CAST(loancaseno AS text) = $2
          AND payment_date >= $3 AND payment_date <= $4
        ORDER BY payment_date ASC, id ASC
      `, [memberNo, loanCaseNo, start, end]);

      const before = await this.dataSource.query(`
        SELECT COALESCE(SUM(principal_amount), 0) AS principal_paid
        FROM loan_repayment_ledger
        WHERE CAST(mbno AS text) = $1
          AND CAST(loancaseno AS text) = $2
          AND payment_date < $3
      `, [memberNo, loanCaseNo, start]);

      const disbursementDate = loan.payment_date ? new Date(loan.payment_date) : null;
      const principalBefore = Number(before[0]?.principal_paid) || 0;
      let openingBalance = disbursementDate && disbursementDate >= start
        ? 0
        : Math.max(0, loanAmount - principalBefore);
      let runningBalance = openingBalance;
      const transactions: any[] = [];

      if (disbursementDate && disbursementDate >= start && disbursementDate <= end && loanAmount > 0) {
        runningBalance = loanAmount;
        transactions.push({
          key: 'disbursement', date: disbursementDate, type: 'DR', amount: loanAmount,
          principalAmount: loanAmount, interestAmount: 0, penalAmount: 0,
          narration: 'Loan disbursement / consolidated principal', voucherNo: '',
          balance: runningBalance,
        });
      }

      for (const payment of payments) {
        // ES-977: a tagged payroll-lag receipt carries this loan's own case number and loan_master.balance counts it, so the
        // statement lists it (flagged isPayrollLagCredit) and it reduces the running balance like any other repayment.
        const principal = Number(payment.principal_amount) || 0;
        const interest = Number(payment.interest_amount) || 0;
        const penal = Number(payment.penal_amount) || 0;
        const amount = Number(payment.payment_amount) || principal + interest + penal;
        runningBalance = Math.max(0, runningBalance - principal);
        transactions.push({
          key: `${payment.date}-${transactions.length}`,
          date: payment.date, type: 'CR', amount,
          principalAmount: principal, interestAmount: interest, penalAmount: penal,
          isPayrollLagCredit: payment.is_payroll_lag_credit === true,
          narration: payment.narration || 'Loan repayment', voucherNo: payment.receipt_no || '',
          balance: runningBalance,
        });
      }

      const paged = transactions.slice(offset || 0, limit === undefined ? undefined : (offset || 0) + limit);
      return {
        metadata: { totalCount: transactions.length, limit: limit || transactions.length, offset: offset || 0 },
        memberNo, memberName, loanCaseNo,
        openingBalance,
        closingBalance: transactions.length ? transactions[transactions.length - 1].balance : openingBalance,
        loan: {
          loanType: loan.loantype, loanAmount, installments: loan.no_of_instal,
          installmentAmount: Number(loan.instal_amt) || 0, interestRate: Number(loan.rate) || 0,
          currentBalance: Number(loan.current_balance) || 0,
        },
        transactions: paged,
      };
    }

    // No case selected: retain the member-wide accounting view. A single
    // principal balance is not meaningful when multiple consolidated loans
    // are mixed together; the UI should select a case for reducing-balance
    // reporting.

    // Base criteria for loan transactions
    // ES-932: loan heads only; 'A10%' also matched A1001 Cash In Hand and listed the cash leg as a loan credit
    const criteria = `WHERE mbno = $1 AND ((code LIKE 'A10%' AND code <> 'A1001') OR acc_type IN ('RLN', 'ELN', 'ALN'))`;
    const params: any[] = [memberNo];
    let filterClause = '';

    if (loanCaseNo) {
      filterClause += ` AND acc_no = $${params.length + 1}`;
      params.push(loanCaseNo);
    }

    if (fromDate) {
      filterClause += ` AND trans_date >= $${params.length + 1}`;
      params.push(fromDate);
    }

    if (toDate) {
      // ES-932: the To date includes that whole day (postings carry a time of day)
      filterClause += ` AND trans_date < ($${params.length + 1}::date + INTERVAL '1 day')`;
      params.push(toDate);
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) FROM ledger ${criteria} ${filterClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    // Get loan transactions
    let query = `
      SELECT 
        trans_date as date,
        trans_type as type,
        trans_amt as amount,
        narration,
        receipt_vchr_no as voucher_no
      FROM ledger
      ${criteria} ${filterClause}
      ORDER BY trans_date ASC, trans_no ASC
    `;

    const queryParams = [...params];
    if (limit !== undefined) {
      query += ` LIMIT $${queryParams.length + 1}`;
      queryParams.push(limit);
    }

    if (offset !== undefined) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(offset);
    }

    const transactions = await this.dataSource.query(query, queryParams);

    let runningBalance = 0;
    const ledgerData = transactions.map((t: any, idx: number) => {
      const amount = parseFloat(t.amount) || 0;
      const isDebit = t.type === 'DR' || t.type === 'D';

      if (isDebit) {
        runningBalance += amount;
      } else {
        runningBalance -= amount;
      }

      return {
        key: ((offset || 0) + idx).toString(),
        date: t.date,
        type: t.type,
        amount: amount,
        narration: t.narration,
        voucherNo: t.voucher_no,
        balance: runningBalance
      };
    });

    return {
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      memberNo,
      memberName,
      loanCaseNo: loanCaseNo || 'All',
      transactions: ledgerData
    };
  }

  /**
   * Get member loan detail
   */
  async getMemberLoanDetail(dto: { memberFrom?: string; memberTo?: string; loanType?: string; limit?: number; offset?: number }) {
    const { limit, offset } = dto;

    // Swap memberFrom and memberTo if they are in wrong order
    let memberFrom = dto.memberFrom;
    let memberTo = dto.memberTo;
    
    if (memberFrom && memberTo) {
      const fromNum = parseFloat(memberFrom);
      const toNum = parseFloat(memberTo);
      if (fromNum > toNum) {
        [memberFrom, memberTo] = [memberTo, memberFrom];
      }
    }

    // ES-717: the legacy "Member's Loan Detail" lists the loan APPLICATIONS (loan_pending: applied / sanctioned amount and date,
    // sureties, sanctioned / paid flags) and takes rate, instalment and balance from loan_master when the loan is running.
    // It used to start from loan_master, so the old and closed loans that exist only as applications (case 3847, member
    // 30001358 ...) were missing, loans with no application row were listed instead, and the sanctioned amount was the
    // consolidated principal of loan_master. Case numbers repeat across members, so both tables are joined on member, case
    // and type (unique in both).
    const baseQuery = `
      FROM loan_pending lp
      LEFT JOIN loan_master loan ON loan.mbno = lp.mbno AND loan.loancaseno = lp.loancaseno AND loan.loantype = lp.loantype
      LEFT JOIN member_master m ON m.mbno = lp.mbno
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN member_master s1 ON s1.mbno = lp.g1mbno
      LEFT JOIN member_master s2 ON s2.mbno = lp.g2mbno
      WHERE 1=1
    `;
    // ES-264: the sureties join compared text casts, so no index could be used (4 s for 500 rows, 8-17 s for the report).
    // The pending row is now the loan's own: case numbers repeat across members (case 1667 belongs to three), and
    // joining on the case number alone gave 9,564 of 14,614 loans another member's applied amount and sureties.

    const params: any[] = [];
    let whereClause = '';

    if (memberFrom) {
      whereClause += ` AND lp.mbno::numeric >= $${params.length + 1}`;
      params.push(memberFrom);
    }

    if (memberTo) {
      whereClause += ` AND lp.mbno::numeric <= $${params.length + 1}`;
      params.push(memberTo);
    }

    if (dto.loanType && dto.loanType !== 'ALL') {
      whereClause += ` AND lp.loantype = $${params.length + 1}`;
      params.push(dto.loanType);
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT 
        lp.mbno as member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        d.name as office_name,
        lp.loantype as loan_type,
        lp.loancaseno as loan_case_no,
        CAST(COALESCE(lp.sanctioned_amt, 0) AS numeric) as loan_amount,
        CAST(COALESCE(loan.balance, 0) AS numeric) as balance,
        COALESCE(loan.rate, 0) as interest_rate,
        COALESCE(loan.no_of_instal, lp.no_of_instal) as total_installments,
        COALESCE(loan.instal_amt, 0) as installment_amount,
        lp.sanctioned_date as disbursement_date,
        lp.app_date as applied_date,
        CAST(COALESCE(lp.applied_amt, 0) AS numeric) as applied_amount,
        lp.flg_sanctioned as flg_sanctioned,
        lp.flg_paid as flg_paid,
        lp.g1mbno as surety1_mbno,
        TRIM(COALESCE(s1.f_name, '') || ' ' || COALESCE(s1.l_name, '')) as surety1_name,
        lp.g2mbno as surety2_mbno,
        TRIM(COALESCE(s2.f_name, '') || ' ' || COALESCE(s2.l_name, '')) as surety2_name
      ${baseQuery} ${whereClause}
      ORDER BY lp.mbno::numeric, lp.loancaseno
    `;

    const queryParams = [...params];
    if (limit !== undefined) {
      query += ` LIMIT $${queryParams.length + 1}`;
      queryParams.push(limit);
    }

    if (offset !== undefined) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(offset);
    }

    const result = await this.dataSource.query(query, queryParams);

    // Fetch Society Details
    const societyDetails = await this.dataSource.query('SELECT * FROM society_details LIMIT 1');
    const society = societyDetails[0] || {};

    return {
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((l: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: l.member_no,
        memberName: l.member_name,
        officeName: l.office_name,
        loanType: l.loan_type,
        loanCaseNo: l.loan_case_no,
        loanAmount: parseFloat(l.loan_amount) || 0,
        balance: parseFloat(l.balance) || 0,
        interestRate: l.interest_rate,
        totalInstallments: l.total_installments,
        installmentAmount: parseFloat(l.installment_amount) || 0,
        disbursementDate: l.disbursement_date,
        appliedDate: l.applied_date,
        appliedAmount: parseFloat(l.applied_amount) || 0,
        // ES-717: member 0 means "no surety" (the legacy prints nothing); it used to be printed as 0
        surety1Mbno: Number(l.surety1_mbno) ? String(l.surety1_mbno) : '',
        surety1Name: Number(l.surety1_mbno) ? (l.surety1_name || '') : '',
        surety2Mbno: Number(l.surety2_mbno) ? String(l.surety2_mbno) : '',
        surety2Name: Number(l.surety2_mbno) ? (l.surety2_name || '') : '',
        // the application's own flags drive the legacy row colours; null when the loan has no application row
        sanctioned: l.flg_sanctioned === null || l.flg_sanctioned === undefined ? null : String(l.flg_sanctioned).trim().toUpperCase() === 'Y',
        paid: l.flg_paid === null || l.flg_paid === undefined ? null : String(l.flg_paid).trim().toUpperCase() === 'Y',
      })),
      societyName: society.name || 'EMP ESPAT EMPLOYEES CO-OP CREDIT SOCIETY LTD.',
      societyAddress: society.address || 'Sector 27A, Nigdi, Pradhikaran, Pune - 411044',
    };
  }

  /**
   * Get surety register
   */
  async getSuretyRegister(dto: { memberFrom?: string; memberTo?: string; memberNo?: string; loanType?: string; limit?: number; offset?: number; includeClosed?: boolean | string }) {
    const { limit, offset, memberFrom, memberTo, memberNo, loanType } = dto;
    const includeClosed = dto.includeClosed === true || String(dto.includeClosed).toLowerCase() === 'true';
    const MAX_MEMBERS = 1000; // the legacy window: "Select Upto 1000 Members"

    const baseQuery = `
      FROM loan_pending lp
      LEFT JOIN member_master m ON m.mbno = lp.mbno
      LEFT JOIN member_master s1 ON s1.mbno = lp.g1mbno
      LEFT JOIN member_master s2 ON s2.mbno = lp.g2mbno
      LEFT JOIN loan_master lm ON lp.loancaseno = lm.loancaseno AND lm.mbno = lp.mbno AND lm.loantype = lp.loantype
      WHERE 1=1
    `;

    const params: any[] = [];
    // ES-1009: a loan that is already closed (balance paid to zero) no longer has a live surety, so it is left out
    // unless the caller asks for it. A loan with no loan_master row yet (sanctioned, not paid out) stays listed
    // and is marked "Not disbursed".
    let whereClause = includeClosed ? '' : ' AND (lm.loancaseno IS NULL OR COALESCE(lm.balance, 0) > 0)';

    // Handle member range filter
    if (memberFrom && memberTo) {
      const a = Number(String(memberFrom).trim());
      const b = Number(String(memberTo).trim());
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) throw new BadRequestException('From and To member numbers must be numbers');
      // the range may be typed either way round
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      // As the legacy: a range of more than 1000 members is refused with a message, never cut short without saying so
      const cnt = await this.dataSource.query(`SELECT COUNT(*) AS n FROM member_master WHERE mbno BETWEEN $1::numeric AND $2::numeric`, [lo, hi]);
      const inRange = parseInt(cnt?.[0]?.n ?? '0', 10) || 0;
      if (inRange > MAX_MEMBERS) {
        throw new BadRequestException(`Select upto ${MAX_MEMBERS} members: this range has ${inRange}. Narrow the From and To member numbers.`);
      }
      // bigint: member numbers go above 2,147,483,647 (test members 9999962xxx), integer overflowed and the report failed
      whereClause += ` AND CAST(lp.mbno AS bigint) BETWEEN CAST($${params.length + 1} AS bigint) AND CAST($${params.length + 2} AS bigint)`;
      params.push(String(lo), String(hi));
    } else if (memberNo) {
      whereClause += ` AND (CAST(lp.mbno AS text) = $${params.length + 1} OR CAST(lp.g1mbno AS text) = $${params.length + 1} OR CAST(lp.g2mbno AS text) = $${params.length + 1})`;
      params.push(memberNo);
    }

    // Handle loan type filter
    if (loanType) {
      whereClause += ` AND lp.loantype = $${params.length + 1}`;
      params.push(loanType);
    }

    const fullName = (a: string) => `REGEXP_REPLACE(TRIM(COALESCE(${a}.prefix, '') || ' ' || COALESCE(${a}.f_name, '') || ' ' || COALESCE(${a}.m_name, '') || ' ' || COALESCE(${a}.l_name, '')), '\\s+', ' ', 'g')`;
    let query = `
      SELECT
        lp.mbno as member_no,
        ${fullName('m')} as member_name,
        lp.loancaseno as loan_no,
        lp.loantype as loan_type,
        CAST(lp.sanctioned_amt AS numeric) as loan_amount,
        lp.g1mbno as surety_mbno,
        ${fullName('s1')} as surety_name,
        lp.g2mbno as surety2_mbno,
        ${fullName('s2')} as surety2_name,
        CAST(COALESCE(lm.balance, 0) AS numeric) as outstanding_balance,
        CASE WHEN lm.loancaseno IS NULL THEN 'Not disbursed' WHEN COALESCE(lm.balance, 0) > 0 THEN 'Running' ELSE 'Closed' END as loan_status
      ${baseQuery} ${whereClause}
      ORDER BY lp.mbno, lp.loancaseno DESC
    `;

    // Every row of a range of at most 1000 members is returned: it used to stop silently at 500 rows.
    // An explicit limit still works (capped), for callers that page.
    const queryParams = [...params];
    if (limit !== undefined && Number(limit) > 0) {
      query += ` LIMIT $${queryParams.length + 1}`;
      queryParams.push(Math.min(Math.floor(Number(limit)), 50000));
    }
    if (offset !== undefined && Number(offset) > 0) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(Math.floor(Number(offset)));
    }

    const result = await this.dataSource.query(query, queryParams);

    // member 0 means "no surety": nothing is printed for it (it used to print 0)
    const has = (v: any) => Number(v) > 0;
    return result.map((r: any, idx: number) => ({
      key: ((Number(offset) || 0) + idx).toString(),
      mbno: r.member_no,
      memberName: r.member_name,
      loanNo: r.loan_no,
      loanType: r.loan_type,
      loanAmount: parseFloat(r.loan_amount) || 0,
      suretyMbno: has(r.surety_mbno) ? String(r.surety_mbno) : '',
      suretyName: has(r.surety_mbno) ? (r.surety_name || '') : '',
      surety2Mbno: has(r.surety2_mbno) ? String(r.surety2_mbno) : '',
      surety2Name: has(r.surety2_mbno) ? (r.surety2_name || '') : '',
      outstandingBalance: parseFloat(r.outstanding_balance) || 0,
      loanStatus: r.loan_status,
    }));
  }

  /**
   * Get loan types list
   */
  async getLoanTypes() {
    const result = await this.dataSource.query(`
      SELECT DISTINCT loantype as code, 
        CASE 
          WHEN loantype = 'RLN' THEN 'Regular Loan'
          WHEN loantype = 'ALN' THEN 'Emergency Loan'
          WHEN loantype = 'ELN' THEN 'Loan Against RD'
          ELSE loantype
        END as name
      FROM loan_master
      WHERE loantype IS NOT NULL
      ORDER BY loantype
    `);

    return result;
  }

  /**
   * Get loan cases for a member
   */
  async getMemberLoanCases(memberNo: string) {
    const result = await this.dataSource.query(`
      SELECT DISTINCT loancaseno as loan_case_no,
        loantype as loan_type,
        CAST(loan_amt AS numeric) as loan_amount,
        payment_date as disbursement_date
      FROM loan_master 
      WHERE mbno = $1 
      ORDER BY loancaseno DESC
    `, [memberNo]);

    return result.map((l: any) => ({
      loanCaseNo: l.loan_case_no,
      loanType: l.loan_type,
      loanAmount: parseFloat(l.loan_amount) || 0,
      disbursementDate: l.disbursement_date
    }));
  }

  /**
   * Get Interest Receivable/Received Statement
   */
  async getInterestStatement(dto: { fromMonth?: number; fromYear?: number; toMonth?: number; toYear?: number; branch?: string; wingNo?: string; fromMember?: string; toMember?: string }) {
    const { fromMonth = 1, fromYear = 2020, toMonth = 12, toYear = 2025 } = dto;

    let receivableQuery = `
      SELECT 
        demand_for_month as month,
        demand_for_year as year,
        SUM(COALESCE(rln_interest, 0) + COALESCE(eln_interest, 0) + COALESCE(aln_interest, 0) + 
            COALESCE(mln_interest, 0) + COALESCE(fln_interest, 0) + COALESCE(edl_interest, 0)) as receivable
      FROM demand_master
      WHERE (demand_for_year > $1 OR (demand_for_year = $1 AND demand_for_month >= $2))
        AND (demand_for_year < $3 OR (demand_for_year = $3 AND demand_for_month <= $4))
    `;

    const receivableParams: any[] = [fromYear, fromMonth, toYear, toMonth];

    if (dto.fromMember) {
      receivableQuery += ` AND mbno >= $${receivableParams.length + 1}`;
      receivableParams.push(dto.fromMember);
    }
    if (dto.toMember) {
      receivableQuery += ` AND mbno <= $${receivableParams.length + 1}`;
      receivableParams.push(dto.toMember);
    }
    if (dto.branch) {
      receivableQuery += ` AND officeno = $${receivableParams.length + 1}`;
      receivableParams.push(dto.branch);
    }
    if (dto.wingNo) {
      receivableQuery += ` AND mbno IN (SELECT mbno FROM member_master WHERE wingno::text = $${receivableParams.length + 1})`;
      receivableParams.push(String(dto.wingNo));
    }

    receivableQuery += ` GROUP BY demand_for_year, demand_for_month ORDER BY demand_for_year, demand_for_month`;

    const receivables = await this.dataSource.query(receivableQuery, receivableParams);

    let receivedQuery = `
      SELECT 
        EXTRACT(MONTH FROM trans_date) as month,
        EXTRACT(YEAR FROM trans_date) as year,
        SUM(CASE WHEN trans_type = 'CR' THEN COALESCE(trans_amt, 0) ELSE -COALESCE(trans_amt, 0) END) as received
      FROM ledger
      WHERE code IN ('I1002', 'I1013', 'I1014', 'I1008')
        AND trans_date >= $1 AND trans_date < ($2::date + INTERVAL '1 day')
        AND COALESCE(mbno, 0) <> 0 -- ES-983: the year-end closing transfer is posted on member 0 and is not member interest
    `;

    const startDate = `${fromYear}-${fromMonth.toString().padStart(2, '0')}-01`;
    // real last day of the month ('2026-09-31' is not a date and made Postgres reject the query)
    const lastDay = new Date(Date.UTC(Number(toYear), Number(toMonth), 0)).getUTCDate();
    const endDate = `${toYear}-${toMonth.toString().padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const receivedParams: any[] = [startDate, endDate];

    if (dto.fromMember) {
      receivedQuery += ` AND mbno >= $${receivedParams.length + 1}`;
      receivedParams.push(dto.fromMember);
    }
    if (dto.toMember) {
      receivedQuery += ` AND mbno <= $${receivedParams.length + 1}`;
      receivedParams.push(dto.toMember);
    }
    // Wing / Office apply to the member's office, same as the receivable side
    if (dto.branch) {
      receivedQuery += ` AND mbno IN (SELECT mbno FROM member_master WHERE officeno::text = $${receivedParams.length + 1})`;
      receivedParams.push(String(dto.branch));
    }
    if (dto.wingNo) {
      receivedQuery += ` AND mbno IN (SELECT mbno FROM member_master WHERE wingno::text = $${receivedParams.length + 1})`;
      receivedParams.push(String(dto.wingNo));
    }

    receivedQuery += ` GROUP BY EXTRACT(YEAR FROM trans_date), EXTRACT(MONTH FROM trans_date)
                       ORDER BY EXTRACT(YEAR FROM trans_date), EXTRACT(MONTH FROM trans_date)`;

    const receivedData = await this.dataSource.query(receivedQuery, receivedParams);

    const resultsMap = new Map();
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

    receivables.forEach((r: any) => {
      const key = `${r.year}-${r.month}`;
      resultsMap.set(key, {
        month: r.month,
        year: r.year,
        demandForMonth: `${monthNames[r.month - 1]} ${r.year}`,
        interestReceived: 0,
        interestReceivable: parseFloat(r.receivable) || 0,
      });
    });

    receivedData.forEach((rec: any) => {
      const key = `${rec.year}-${rec.month}`;
      if (resultsMap.has(key)) {
        const entry = resultsMap.get(key);
        entry.interestReceived = parseFloat(rec.received) || 0;
      } else {
        resultsMap.set(key, {
          month: rec.month,
          year: rec.year,
          demandForMonth: `${monthNames[rec.month - 1]} ${rec.year}`,
          interestReceived: parseFloat(rec.received) || 0,
          interestReceivable: 0,
        });
      }
    });

    return Array.from(resultsMap.values())
      .map((item, idx) => ({
        key: idx.toString(),
        ...item,
        amount: item.interestReceivable + item.interestReceived
      }))
      .sort((a, b) => (a.year !== b.year ? a.year - b.year : a.month - b.month));
  }
  /**
   * Get Loan Nil Certificate (NOC)
   */
  async getLoanNilCertificate(memberNo: string) {
    const no = String(memberNo ?? '').trim();
    if (!/^\d+$/.test(no)) throw new BadRequestException('Member number must be a number');

    // The member first: a certificate must never say "no outstanding loan" for a member that does not exist
    // (it used to answer "Member 999 ... nil" for any number).
    const memberRes = await this.dataSource.query(`
      SELECT REGEXP_REPLACE(TRIM(COALESCE(prefix, '') || ' ' || COALESCE(f_name, '') || ' ' || COALESCE(m_name, '') || ' ' || COALESCE(l_name, '')), '\\s+', ' ', 'g') AS member_name,
             memb_date AS doj
      FROM member_master WHERE mbno = $1::numeric LIMIT 1
    `, [no]);
    if (!Array.isArray(memberRes) || memberRes.length === 0) throw new NotFoundException(`Member ${no} not found`);
    const member = memberRes[0];

    // Active loans: a loan is outstanding while its principal balance is above zero
    const activeLoans = await this.dataSource.query(`
      SELECT
        loantype AS loan_type,
        loancaseno AS case_no,
        CAST(balance AS numeric) AS balance
      FROM loan_master
      WHERE mbno = $1::numeric AND CAST(balance AS numeric) > 0
      ORDER BY loantype, loancaseno
    `, [no]);

    // ES-896: the dues the certificate must show: unpaid instalments' interest and penal worked out by the same due engine the
    // repayment window uses. A loan whose dues cannot be worked out is not guessed at (dues stay 0 and the loan is still outstanding).
    const today = new Date();
    const dues = await Promise.all(activeLoans.map(async (l: any) => {
      try {
        const st = await this.repayment.getDueStatus(String(l.case_no), today, { mbno: no, loantype: String(l.loan_type ?? '').trim() });
        const unpaid: any[] = st?.unpaidInstallments || [];
        const sum = (k: string) => Math.round(unpaid.reduce((s, u) => s + (Number(u?.[k]) || 0), 0) * 100) / 100;
        return { interestDue: sum('interestDue'), penalDue: sum('penalDue') };
      } catch {
        return { interestDue: 0, penalDue: 0 };
      }
    }));

    const typeName = (t: string) => (t === 'RLN' ? 'Regular Loan' : t === 'ALN' ? 'Emergency Loan' : t === 'ELN' ? 'Loan Against RD' : t);
    // The window prints the data directly; the global response wrapper adds the success envelope once
    // (this method used to wrap it a second time, so the window never found the member and said "not found").
    return {
      memberNo: String(Number(no)),
      memberName: member.member_name,
      joiningDate: member.doj,
      isNil: activeLoans.length === 0,
      outstandingLoans: activeLoans.map((l: any, i: number) => ({
        headName: typeName(String(l.loan_type ?? '').trim()),
        headCode: l.case_no,
        balance: Math.round((parseFloat(l.balance) || 0) * 100) / 100,
        interestDue: dues[i].interestDue, // ES-896
        penalDue: dues[i].penalDue,
      })),
    };
  }

  /**
   * Get loan contributions register
   * Shows loan details and related transactions for a member
   */
  async getLoanContributionsRegister(dto: { memberNo: string; fromDate: string; toDate: string }) {
    const { memberNo, fromDate, toDate } = dto;
    if (!/^\d+$/.test(String(memberNo ?? '').trim())) throw new BadRequestException('Member number must be a number');
    // a reversed period used to be accepted and the register came out empty or odd
    if (fromDate && toDate && String(fromDate) > String(toDate)) throw new BadRequestException('From date cannot be after To date');

    // 1. Get Member Info
    const memberRes = await this.dataSource.query(`
      SELECT 
        mbno, 
        REGEXP_REPLACE(TRIM(COALESCE(prefix, '') || ' ' || COALESCE(f_name, '') || ' ' || COALESCE(m_name, '') || ' ' || COALESCE(l_name, '')), '\\s+', ' ', 'g') as name,
        present_address as address
      FROM member_master 
      WHERE mbno = $1::numeric
    `, [String(memberNo).trim()]);

    if (memberRes.length === 0) {
      throw new NotFoundException('Member not found');
    }

    const member = memberRes[0];

    // 2. Get Loans for this member
    const loans = await this.dataSource.query(`
      SELECT 
        loancaseno, loantype, CAST(loan_amt AS numeric) as loan_amt,
        payment_date as disbursement_date, CAST(rate AS numeric) as rate,
        no_of_instal, CAST(instal_amt AS numeric) as instal_amt,
        CAST(balance AS numeric) as balance, purpose
      FROM loan_master
      WHERE CAST(mbno AS text) = $1
    `, [memberNo]);

    const loanContributions = [];
    let totalCredits = 0;
    let totalDebits = 0;
    let totalTransactions = 0;

    for (const loan of loans) {
      // 3. Read repayments from the component ledger. The generic `ledger`
      // table only stores the total EMI, which is not sufficient to calculate
      // a reducing-balance principal position.
      const transactions = await this.dataSource.query(`
        SELECT
          payment_date as transaction_date,
          receipt_no as voucher_no,
          narration,
          CAST(payment_amount AS numeric) AS payment_amount,
          CAST(principal_amount AS numeric) AS principal_amount,
          CAST(interest_amount AS numeric) AS interest_amount,
          CAST(penal_amount AS numeric) AS penal_amount
        FROM loan_repayment_ledger
        WHERE CAST(mbno AS text) = $1
          AND CAST(loancaseno AS text) = $2
          AND payment_date >= $3 AND payment_date <= $4
        ORDER BY payment_date ASC, id ASC
      `, [memberNo, loan.loancaseno, fromDate, toDate]);

      const mappedTransactions = transactions.map((t: any) => {
        const amount = parseFloat(t.payment_amount) || 0;
        const principal = parseFloat(t.principal_amount) || 0;
        const interest = parseFloat(t.interest_amount) || 0;
        const penal = parseFloat(t.penal_amount) || 0;
        totalCredits += amount;
        totalTransactions++;

        return {
          transactionDate: t.transaction_date,
          transactionType: 'CR',
          transactionAmount: amount,
          principalAmount: principal,
          interestAmount: interest,
          penalAmount: penal,
          narration: t.narration,
          voucherNo: t.voucher_no
        };
      });

      loanContributions.push({
        loanDetails: {
          loanType: loan.loantype,
          loanCaseNo: loan.loancaseno,
          loanAmount: parseFloat(loan.loan_amt) || 0,
          disbursementDate: loan.disbursement_date,
          interestRate: parseFloat(loan.rate) || 0,
          numberOfInstallments: parseInt(loan.no_of_instal) || 0,
          installmentAmount: parseFloat(loan.instal_amt) || 0,
          outstandingBalance: parseFloat(loan.balance) || 0,
          purpose: loan.purpose
        },
        transactions: mappedTransactions
      });
    }

    return {
      memberNo: member.mbno,
      memberName: member.name,
      address: member.address || 'Address not available',
      fromDate,
      toDate,
      loanContributions,
      totalTransactions,
      summary: {
        totalDebits,
        totalCredits
      }
    };
  }
}
