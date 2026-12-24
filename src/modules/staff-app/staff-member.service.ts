import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { LoanQueryService } from '../loan/services-v2/loan-query.service';
import { LoanRepaymentService } from '../loan/services-v2/loan-repayment.service';
import { RdBalanceEventsService } from '../rd/services/rd-balance-events.service';
import { postingDateAsDate, resolvePostingDate } from '../shared/utils/posting-date';

export interface StaffLoan {
  type: string | null;
  caseNo: string;
  amount: number | null;
  monthlyPrincipal: number | null;
  principalOwed: number | null;
  rate: number | null;
  slot: 1 | 2 | null;
  /** Months due and not fully paid, with the PRINCIPAL already paid towards each. This month is not listed while it is in its
   *  grace days, like on the desktop. Left out when it is not known: an empty list means nothing is due. */
  unpaidMonths?: Array<{ month: string; paid: number }>;
  /** What the EMI really charges a month, for loans that follow neither slot. */
  monthlyInterest: number | null;
  /** Months still to come, and the closing amount on the desktop on `asOf`, before RD and shares are used. */
  monthsLeft: number | null;
  closingAmount: number | null;
  interestDue: number | null;
  penaltyDue: number | null;
  rdHeld: number | null;
  /** Why a figure is missing, for the person reading the log or the answer. */
  note?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
/** null for a figure that is missing or not above zero: a loan always has an amount, a monthly principal and a rate. */
const positive = (v: unknown): number | null => (Number.isFinite(Number(v)) && Number(v) > 0 ? round2(Number(v)) : null);

/**
 * The slot whose delay interest is really in the EMI, to within one rupee a month. `delay_months` does not tell: 2 is both slot 2
 * and a late-month slot 1. null when neither fits (many migrated loans): the phone works out the interest of all remaining
 * months from the slot, so a slot that does not fit would give a wrong closing amount.
 */
export function slotOf(amount: number, monthlyPrincipal: number, monthlyInterest: number, rate: number, months: number): 1 | 2 | null {
  const reducing = (rate / 1200) * monthlyPrincipal * ((months * (months + 1)) / 2);
  const fits = (slot: number) => Math.abs((reducing + slot * amount * (rate / 1200)) / months - monthlyInterest) < 1;
  return fits(1) === fits(2) ? null : fits(1) ? 1 : 2;
}

/**
 * ES-1251: what the calculators on a staff phone need from one member. Only reads, and only through the services behind the
 * desktop windows, so both show the same figures. Every field is named here one by one: nothing else of a member can get out.
 */
@Injectable()
export class StaffMemberService {
  private readonly logger = new Logger(StaffMemberService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly loans: LoanQueryService,
    private readonly repayment: LoanRepaymentService,
    private readonly rd: RdBalanceEventsService,
  ) {}

  /** At most 8 members, by the start of the number or by parts of the name. */
  async search(words: unknown): Promise<Array<{ memberNo: string; name: string }>> {
    const q = typeof words === 'string' ? words.trim().slice(0, 60) : '';
    if (q.length < 2) throw new BadRequestException('Type at least 2 letters or numbers.');
    // a typed % _ \ is searched as itself
    const parts = q.split(/\s+/).slice(0, 5).map((p) => p.replace(/[\\%_]/g, '\\$&'));
    const byNumber = /^\d+$/.test(q);
    const rows = await this.dataSource.query(
      byNumber
        ? `SELECT mbno::text AS no, f_name, m_name, l_name FROM member_master WHERE mbno::text LIKE $1 ORDER BY length(mbno::text), mbno LIMIT 8`
        : `SELECT mbno::text AS no, f_name, m_name, l_name FROM member_master
            WHERE ${parts.map((_, i) => `concat_ws(' ', f_name, m_name, l_name) ILIKE $${i + 1}`).join(' AND ')}
            ORDER BY f_name, l_name, mbno LIMIT 8`,
      byNumber ? [`${q}%`] : parts.map((p) => `%${p}%`),
    );
    return rows.map((r: any) => ({ memberNo: r.no, name: this.nameOf(r) }));
  }

  async member(memberNo: string) {
    if (!/^\d{1,12}$/.test(memberNo)) throw new BadRequestException('The member number must be a number.');
    const [row] = await this.dataSource.query(
      `SELECT mbno::text AS no, f_name, m_name, l_name, to_char(memb_date, 'YYYY-MM-DD') AS joined FROM member_master WHERE mbno = $1::numeric`,
      [memberNo],
    );
    if (!row) throw new NotFoundException(`Member ${memberNo} was not found.`);
    const no: string = row.no;
    // one date for every figure: the one Loan Early Closure uses on the desktop (the Day-End working date, not the PC clock)
    const { date } = await resolvePostingDate(this.dataSource, 'LOAN_EARLY_CLOSURE');
    const asOf = postingDateAsDate(date);

    const [loans, balance, locked, shares] = await Promise.all([
      this.loansOf(no, asOf),
      this.orNull('RD balance', no, () => this.rd.getTotalCurrentHoldings(no)),
      this.orNull('locked RD', no, () => this.rd.getLockedAmount(no)),
      this.orNull('shares', no, async () => (await this.loans.getMemberBalancesSummary(no)).shareBalance),
    ]);
    return {
      memberNo: no,
      name: this.nameOf(row),
      joinedOn: row.joined ?? null,
      asOf: date,
      loans,
      rd: { balance, locked },
      // month-end balances belong to Dividend, which is on hold
      shares: { balance: shares, monthEnd: 'NOT_AVAILABLE' },
    };
  }

  private async loansOf(memberNo: string, asOf: Date): Promise<StaffLoan[]> {
    const [all, [known], liens] = await Promise.all([
      this.loans.getMemberLoansFromMaster(memberNo),
      this.dataSource.query(`SELECT count(*)::int AS n FROM loan_master WHERE mbno = $1::numeric`, [memberNo]),
      this.orNull('RD held for loans', memberNo, () => this.dataSource.query(
        `SELECT loancaseno::text AS "caseNo", SUM(lien_amount)::float8 AS held FROM rd_lien WHERE mbno = $1::numeric AND status = 'ACTIVE' GROUP BY 1`,
        [memberNo],
      ) as Promise<Array<{ caseNo: string; held: number }>>),
    ]);
    // the loan list answers a database fault with an empty list: that must not reach a phone as "no loans"
    if (all.length === 0 && known.n > 0) throw new ServiceUnavailableException('The loans of this member could not be read. Try again.');

    const result: StaffLoan[] = [];
    for (const loan of all.filter((l: any) => l.balance > 0)) {
      result.push(await this.loanOf(memberNo, loan, asOf, liens && (liens.find((l) => l.caseNo === String(loan.loancaseno))?.held ?? 0)));
    }
    return result;
  }

  private async loanOf(memberNo: string, loan: any, asOf: Date, held: number | null): Promise<StaffLoan> {
    const type = String(loan.loantype ?? '').trim().toUpperCase();
    const answer: StaffLoan = {
      type: ['RLN', 'ALN', 'ELN'].includes(type) ? type : null,
      caseNo: String(loan.loancaseno),
      amount: positive(loan.loan_amt),
      monthlyPrincipal: null,
      principalOwed: null,
      rate: positive(loan.rate),
      slot: null,
      monthlyInterest: null,
      monthsLeft: null,
      closingAmount: null,
      interestDue: null,
      penaltyDue: null,
      rdHeld: held,
    };
    try {
      // the same quote as Loan Early Closure, so all figures belong together: payments up to asOf, this month's grace days
      const q = await this.repayment.calculateEarlyClosure(answer.caseNo, asOf, 0, false, memberNo, false, false, loan.loantype);
      const months = Number(q.noOfInstal);
      answer.amount = positive(q.loanAmt);
      answer.monthlyPrincipal = positive(q.effectiveSchedule?.monthlyPrincipal ?? q.loanAmt / months);
      if (q.instalAmt > 0 && answer.monthlyPrincipal) answer.monthlyInterest = round2(Math.max(0, q.instalAmt - answer.monthlyPrincipal));
      if (answer.amount && answer.monthlyPrincipal && answer.monthlyInterest !== null && answer.rate) {
        answer.slot = slotOf(answer.amount, answer.monthlyPrincipal, answer.monthlyInterest, answer.rate, months);
      }
      if (!answer.slot) answer.note = 'The monthly interest of this loan follows neither slot 1 nor slot 2.';
      answer.unpaidMonths = q.unpaidInstallments.map((u: any) => ({
        month: u.dueDate.slice(0, 7),
        paid: round2(Math.max(0, answer.monthlyPrincipal! - u.principalDue)),
      }));
      answer.interestDue = q.nrInterest;
      answer.penaltyDue = q.penalInterest;
      if (loan.ledgerShowsRepaid) {
        // the desktop warns about the same thing in Loan Early Closure
        answer.note = 'The ledger shows this loan as repaid. Check it on the desktop.';
      } else {
        answer.principalOwed = round2(q.outstandingPrincipal);
        answer.monthsLeft = q.futureInstallmentCount;
        answer.closingAmount = q.finalClosureAmount;
      }
    } catch (e: any) {
      // one loan with a problem must not hide the others
      this.logger.warn(`Loan ${answer.caseNo} of member ${memberNo} could not be worked out: ${e?.message}`);
      answer.note = 'The desktop refuses to work out this loan. Check it there.';
    }
    return answer;
  }

  private nameOf(r: any): string {
    return [r.f_name, r.m_name, r.l_name].map((x) => String(x ?? '').trim()).filter(Boolean).join(' ');
  }

  private async orNull<T>(what: string, memberNo: string, read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (e: any) {
      this.logger.warn(`${what} of member ${memberNo} is not known: ${e?.message}`);
      return null;
    }
  }
}
