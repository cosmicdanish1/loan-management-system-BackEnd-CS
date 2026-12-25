import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { FY_DATE_COLUMNS_SQL } from '../../dividend/fy-dates';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { MOBILE_DS } from '../mobile.constants';
import { FeatureFlagService } from './feature-flag.service';
import { MemberCtx } from './member-data.service';
import { ClosedDepositYear, DIVIDEND_HEAD, EARNING_YEARS, EarningLine, fyStartOf, INTEREST_HEAD, SettledDividend, toEarnings } from './member-earnings.mapper';

/** The two switches of app tickets FM-49 and FM-50, off until the society switches them on. Same as add-mobile-earnings-salary.sql. */
const FLAG_ROWS = `INSERT INTO mobile_feature_flag (key, enabled, description) VALUES
  ('earnings', false, 'What your money earned: dividend and deposit interest'),
  ('salary', false, 'From your salary: monthly deductions asked and received') ON CONFLICT (key) DO NOTHING`;

/**
 * "What your money earned": dividend and interest on the compulsory deposit, read-only.
 *
 * Read from the ledger (the passbook), because only there it is certain that the member got the money. dividend_master and
 * rd_financial_year_summary only add the rate and base where the office stored them; older years have neither.
 */
@Injectable()
export class MemberEarningsService implements OnModuleInit {
  private readonly logger = new Logger(MemberEarningsService.name);

  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource, private readonly flags: FeatureFlagService) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.ds.query(FLAG_ROWS);
    } catch (e) {
      this.logger.error(`The switches for earnings and salary could not be made: ${(e as Error).message}`);
    }
  }

  async earnings(ctx: MemberCtx) {
    await this.flags.assertOn('earnings');
    const asOf = String((await getWorkingDateText(this.ds)) ?? systemDateText()).slice(0, 10);
    // The running year counts too (a late credit); March brings the interest of the year that is ending.
    const from = `${fyStartOf(asOf) - EARNING_YEARS}-04-01`;
    const [lines, dividends, closed]: [EarningLine[], SettledDividend[], ClosedDepositYear[]] = await Promise.all([
      // One member's own lines (idx_ledger_mbno_date), then only the vouchers that hold interest or dividend.
      this.ds.query(
        `SELECT day, voucher, code, net::text AS net, narration
           FROM (SELECT to_char(trans_date, 'YYYY-MM-DD') AS day, COALESCE(TRIM(receipt_vchr_no), '') AS voucher, TRIM(code) AS code,
                        SUM(CASE UPPER(TRIM(trans_type)) WHEN 'DR' THEN trans_amt WHEN 'CR' THEN -trans_amt ELSE 0 END) AS net,
                        MAX(narration) AS narration,
                        BOOL_OR(TRIM(code) IN ('${INTEREST_HEAD}', '${DIVIDEND_HEAD}'))
                          OVER (PARTITION BY to_char(trans_date, 'YYYY-MM-DD'), COALESCE(TRIM(receipt_vchr_no), '')) AS hit
                   FROM ledger
                  WHERE mbno = $1::numeric AND trans_date >= $2::timestamp
                  GROUP BY 1, 2, 3) x
          WHERE hit
          ORDER BY day, voucher, code`,
        [ctx.mbno, from],
      ),
      this.ds.query(
        `SELECT year, share_amount, dividend_rate, dividend_amount, voucher_no
           FROM dividend_master WHERE mbno = $1 AND (is_paid = 'Y' OR credited_at IS NOT NULL) ORDER BY year`,
        [ctx.mbno],
      ),
      this.ds.query(
        `SELECT LEFT(y.fy_start, 4)::int AS year, s.opening_balance_interest_rate AS rate, s.total_interest_credited AS amount
           FROM rd_financial_year_summary s
           JOIN (SELECT yearcode, ${FY_DATE_COLUMNS_SQL} FROM yearend) y ON y.yearcode = s.yearcode
          WHERE s.mbno = $1::numeric AND s.closed_at IS NOT NULL`,
        [ctx.mbno],
      ),
    ]);
    return { asOf, ...toEarnings({ lines, dividends, closed }) };
  }
}
