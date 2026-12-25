import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { MOBILE_DS } from '../mobile.constants';
import { FeatureFlagService } from './feature-flag.service';
import { MemberCtx } from './member-data.service';
import { PremiumRow, toPremium } from './member-more.mapper';

const PREMIUM_YEARS = 5;

/**
 * Group insurance (ACC-05), read-only: the premiums taken from the member's compulsory deposit.
 *
 * Read from the ledger (credit of head L1003 against a debit of L1004 in the same journal voucher), because the desktop's Group
 * Insurance window posts there too and the years before that window exist nowhere else. Claims and settlements also use L1003, but
 * never against the member's own deposit in a journal, so they do not come up. The books hold no sum insured, no policy and no
 * "covered until": the answer must not claim them.
 */
@Injectable()
export class MemberInsuranceService {
  constructor(@InjectDataSource(MOBILE_DS) private readonly ds: DataSource, private readonly flags: FeatureFlagService) {}

  async insurance(ctx: MemberCtx) {
    await this.flags.assertOn('insurance');
    const asOf = String((await getWorkingDateText(this.ds)) ?? systemDateText()).slice(0, 10);
    const [premiums, [member]]: [PremiumRow[], any[]] = await Promise.all([
      this.ds.query(
        `SELECT p.day, p.amount, to_char(r.fy_start, 'YYYY-MM-DD') AS fy_start, to_char(r.fy_end, 'YYYY-MM-DD') AS fy_end, c.months
           FROM (SELECT to_char(trans_date, 'YYYY-MM-DD') AS day, TRIM(receipt_vchr_no) AS voucher,
                        SUM(CASE WHEN TRIM(code) <> 'L1003' THEN 0 WHEN UPPER(TRIM(trans_type)) = 'CR' THEN trans_amt ELSE -trans_amt END)::text AS amount
                   FROM ledger
                  WHERE mbno = $1::numeric AND trans_date >= $2::date - make_interval(years => ${PREMIUM_YEARS}) AND TRIM(code) IN ('L1003', 'L1004')
                    AND UPPER(TRIM(vchr_type)) = 'J'
                  GROUP BY 1, 2
                 HAVING SUM(CASE WHEN TRIM(code) <> 'L1003' THEN 0 WHEN UPPER(TRIM(trans_type)) = 'CR' THEN trans_amt ELSE -trans_amt END) > 0
                    AND SUM(CASE WHEN TRIM(code) <> 'L1004' THEN 0 WHEN UPPER(TRIM(trans_type)) = 'DR' THEN trans_amt ELSE -trans_amt END) > 0) p
           LEFT JOIN group_insurance_run r ON TRIM(r.voucher_no::text) = p.voucher AND to_char(r.posting_date, 'YYYY-MM-DD') = p.day AND r.status = 'POSTED'
           LEFT JOIN group_insurance_charge c ON c.run_id = r.id AND c.mbno = $1::numeric
          ORDER BY p.day DESC, p.voucher DESC`,
        [ctx.mbno, asOf],
      ),
      this.ds.query(`SELECT TRIM(nominee_name) AS name, TRIM(nominee_relation) AS relation FROM member_master WHERE mbno = $1::numeric`, [ctx.mbno]),
    ]);
    return {
      asOf,
      status: premiums.length ? ('PREMIUM_RECORDED' as const) : ('NONE' as const),
      premiums: premiums.map(toPremium),
      nominee: member?.name ? { name: String(member.name), relation: member.relation || null } : null,
    };
  }
}
