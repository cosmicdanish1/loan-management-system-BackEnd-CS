import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { MOBILE_DS } from '../mobile.constants';
import { FeatureFlagService } from './feature-flag.service';
import { MemberCtx } from './member-data.service';
import { DemandRepayment, DemandRow, MemberLoan, monthIndex, SALARY_MONTHS, toSalaryMonths } from './member-salary.mapper';

/**
 * "From your salary": what the society asked the member's office to take each month (demand_master) and what came, read-only.
 * Never the salary: it is not read here.
 */
@Injectable()
export class MemberSalaryService {
  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource, private readonly flags: FeatureFlagService) {}

  async deductions(ctx: MemberCtx) {
    await this.flags.assertOn('salary');
    const today = systemDateText();
    const asOf = String((await getWorkingDateText(this.ds)) ?? today).slice(0, 10);
    // Deductions can be posted while the Day-End date is behind the calendar, so the later of the two is "this month".
    const now = asOf > today ? asOf : today;
    const current = monthIndex(Number(now.slice(0, 4)), Number(now.slice(5, 7)));
    // Next month's list may be ready already. The months are named one by one because the only index of demand_master starts with them.
    const months = Array.from({ length: SALARY_MONTHS + 1 }, (_, i) => current + 1 - i);
    const y = months.map((m) => Math.floor(m / 12));
    const m = months.map((i) => (i % 12) + 1);

    const rows: DemandRow[] = await this.ds.query(
      `SELECT d.demand_for_year AS year, d.demand_for_month AS month, d.totaldemand AS total, d.balance_for_month AS balance,
              COALESCE(TRIM(d.demand_posted), 'N') = 'Y' AS posted, to_char(d.dmnd_post_date, 'YYYY-MM-DD') AS posted_on,
              (SELECT COALESCE(SUM(a.adjustment_amount), 0) FROM short_recovery_adjustment a WHERE a.demand_id = d.dmnd_srno AND d.dmnd_srno > 0) AS written_off, -- old rows all have 0
              (COALESCE(TRIM(d.receipt_vchr_no), '') <> '' AND EXISTS (
                 SELECT 1 FROM demand_receipt r WHERE r.mbno = d.mbno AND r.receipt_vchr_no = d.receipt_vchr_no)) AS at_counter,
              d.rln_installment_amount AS rln, d.rln_interest, d.aln_installment_amount AS aln, d.aln_interest,
              d.eln_installment_amount AS eln, d.eln_interest, d.mln_installment_amount AS mln, d.mln_interest,
              COALESCE(d.cd_amount, 0) + COALESCE(d.rd_amount, 0) AS deposit, d.md_amount AS frs1, d.md1_amount AS frs2, d.shr_amount AS shares
         FROM unnest($2::int[], $3::int[]) AS w(y, m)
         JOIN demand_master d ON d.demand_for_month = w.m AND d.demand_for_year = w.y AND d.mbno = $1::numeric
        WHERE COALESCE(TRIM(d.sd), 'N') <> 'H'`, // H = written by a counter receipt, never asked from the office
      [ctx.mbno, y, m],
    );
    if (!rows.length) return { asOf, months: [] };

    const [repayments, loans]: [DemandRepayment[], MemberLoan[]] = await Promise.all([
      this.ds.query(
        `SELECT payment_year AS year, payment_month AS month, TRIM(loantype) AS loantype, loancaseno AS caseno, SUM(payment_amount) AS amount
           FROM loan_repayment_ledger
          WHERE mbno = $1::numeric AND payment_source = 'DEMAND' AND payment_year BETWEEN $2 AND $3
          GROUP BY 1, 2, 3, 4 ORDER BY 3 DESC, 4`,
        [ctx.mbno, Math.min(...y), Math.max(...y)],
      ),
      this.ds.query(
        `SELECT DISTINCT TRIM(loantype) AS loantype, loancaseno::text AS caseno, to_char(payment_date, 'YYYY-MM-DD') AS given_on,
                (COALESCE(balance, 0) > 0 AND consolidated_into_loancaseno IS NULL) AS running
           FROM loan_master WHERE mbno = $1::numeric`,
        [ctx.mbno],
      ),
    ]);
    return { asOf, months: toSalaryMonths({ current, rows, repayments, loans }) };
  }
}
