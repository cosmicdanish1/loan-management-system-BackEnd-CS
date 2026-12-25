import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MemberBalanceService } from '../../member/services-v2/member-balance.service';
import { RdInterestCalculationService } from '../../rd/services/rd-interest-calculation.service';
import { RdMemberConfigService } from '../../rd/services/rd-member-config.service';
import { RdRepaymentService } from '../../rd/services/rd-repayment.service';
import { getWorkingDateText, postingDateAsDate, systemDateText } from '../../shared/utils/posting-date';
import { MOBILE_DS } from '../mobile.constants';
import { FeatureFlagService } from './feature-flag.service';
import { MemberCtx } from './member-data.service';
import { toRecurringDeposit } from './member-deposit.mapper';

/**
 * The member's own recurring deposit, read-only.
 *
 * In this society RD and CD are ONE running deposit per member (head L1004): no account number, no term, no maturity date.
 * It is collected month by month in a financial year and interest is added once, at the year end. So the answer is one
 * deposit with the months of the current year, not a list of fixed-term accounts.
 *
 * Every figure comes from the services behind the desktop windows; no interest is worked out here:
 *  - balance: the same stored balance as GET /mobile/accounts (compulsoryDeposit) and the RD/CD Repayment window;
 *  - months paid, missed or not posted yet, and the interest: the RD/CD Interest window (`explain`). It also reads payroll
 *    deposits that are only in the ledger, which the instalment table does not have;
 *  - what is due in a month: the RD/CD Repayment window.
 */
@Injectable()
export class MemberDepositService {
  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly balances: MemberBalanceService,
    private readonly rdInterest: RdInterestCalculationService,
    private readonly rdConfig: RdMemberConfigService,
    private readonly rdRepayment: RdRepaymentService,
    private readonly flags: FeatureFlagService,
  ) {}

  async recurring(ctx: MemberCtx) {
    await this.flags.assertOn('rd');
    // The Day-End working date, like the loan instalments, never the clock of the PC.
    const asOf = String((await getWorkingDateText(this.ds)) ?? systemDateText()).slice(0, 10);
    const years: Array<{ yearcode: number }> = await this.ds.query(
      `SELECT yearcode FROM yearend WHERE start_date::date <= $1::date AND end_date::date >= $1::date ORDER BY start_date DESC LIMIT 1`,
      [asOf],
    );
    if (!years.length) {
      throw new ServiceUnavailableException({ statusCode: 503, code: 'DATA_UNAVAILABLE', message: 'Your deposit cannot be shown right now. Please try again later.' });
    }
    const yearcode = Number(years[0].yearcode);
    const [quick, year, dues, monthlyAmount] = await Promise.all([
      this.balances.getQuickBalance(ctx.mbno),
      this.rdInterest.explain(ctx.mbno, yearcode),
      this.rdRepayment.getPendingInstallments(ctx.mbno, yearcode),
      this.rdConfig.getCurrentAmount(ctx.mbno, yearcode, postingDateAsDate(asOf)),
    ]);
    return { asOf, deposit: toRecurringDeposit({ asOf, balance: quick.compulsoryDeposit, monthlyAmount, year, dues }) };
  }
}
