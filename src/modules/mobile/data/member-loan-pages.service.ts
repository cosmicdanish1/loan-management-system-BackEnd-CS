import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { getMemberStatus } from '../../loan/loan-member-status';
import { LoanEarlyClosureHoldService } from '../../loan/services-v2/early-closure/loan-early-closure-hold.service';
import { LoanEligibilityService } from '../../loan/services-v2/loan-eligibility.service';
import { findPendingVoucherForLoan } from '../../loan/services-v2/loan-pending-voucher.util';
import { LoanQueryService } from '../../loan/services-v2/loan-query.service';
import { LoanRepaymentService } from '../../loan/services-v2/loan-repayment.service';
import { ReagreementDocumentService } from '../../loan/services-v2/reagreement/reagreement-document.service';
import { getWorkingDateText, systemDateText } from '../../shared/utils/posting-date';
import { MOBILE_DS } from '../mobile.constants';
import { FeatureFlagService } from './feature-flag.service';
import { MemberCtx, MemberDataService } from './member-data.service';
import { borrowNo, borrowYes, forMemberCopy, largestLoan, memberCopyLayout, toClosureQuote, toPaper, toSuretyLoan } from './member-more.mapper';
import { dateOnly } from './member-view.mappers';
import { JobGate } from './statement-pdf.service';

/** Switches of app tickets FM-40, FM-41 and FM-43, off until the society switches them on. Same as add-mobile-loan-pages.sql. */
const FLAG_ROWS = `INSERT INTO mobile_feature_flag (key, enabled, description) VALUES
  ('closure', false, 'Close a loan early: what it would cost today'),
  ('borrow', false, 'How much can I borrow'),
  ('papers', false, 'Loan papers: the member''s copy of a new agreement') ON CONFLICT (key) DO NOTHING`;

const MAX_SURETY_LOANS = 50;
const LOAN_TYPES = ['RLN', 'ALN', 'ELN'] as const;

const askOffice = () => new ConflictException({ statusCode: 409, code: 'CLOSURE_ASK_OFFICE', message: 'The office has to work out this amount. Please ask there.' });
const paperNotFound = () => new NotFoundException({ statusCode: 404, code: 'PAPER_NOT_FOUND', message: 'This paper was not found' });

/**
 * Four read-only loan pages: loans where I am surety, early closure, how much I can borrow, loan papers.
 * Every figure comes from the service the desktop window uses; this class only decides what may be shown. Loans are worked out one
 * after the other, so one member never holds more than one connection of the desktop's pool.
 */
@Injectable()
export class MemberLoanPagesService implements OnModuleInit {
  private readonly logger = new Logger(MemberLoanPagesService.name);
  private readonly pdfGate = new JobGate();

  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly flags: FeatureFlagService,
    private readonly data: MemberDataService,
    private readonly loanQuery: LoanQueryService,
    private readonly repayment: LoanRepaymentService,
    private readonly closureHold: LoanEarlyClosureHoldService,
    private readonly eligibility: LoanEligibilityService,
    private readonly documents: ReagreementDocumentService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.ds.query(FLAG_ROWS);
    } catch (e) {
      this.logger.error(`The switches for the loan pages could not be made: ${(e as Error).message}`);
    }
  }

  private async asOf(): Promise<string> {
    return String((await getWorkingDateText(this.ds)) ?? systemDateText()).slice(0, 10);
  }

  // ───────────── loans where I am surety ─────────────

  /** Running loans of OTHER members with this member as first or second surety, as in the desktop's Surety Register. */
  async suretyLoans(ctx: MemberCtx) {
    await this.flags.assertOn('surety');
    const rows: Array<{ mbno: string; caseno: string; loantype: string; name: string }> = await this.ds.query(
      `SELECT DISTINCT lp.mbno::text AS mbno, lp.loancaseno::text AS caseno, TRIM(lp.loantype) AS loantype,
              REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') AS name
         FROM loan_pending lp
         JOIN loan_master lm ON lm.loancaseno = lp.loancaseno AND lm.mbno = lp.mbno AND lm.loantype = lp.loantype
         JOIN member_master m ON m.mbno = lp.mbno
        WHERE (lp.g1mbno = $1::numeric OR lp.g2mbno = $1::numeric) AND lp.mbno <> $1::numeric
          AND lm.balance > 0 AND lm.consolidated_into_loancaseno IS NULL
        ORDER BY name, loantype, caseno LIMIT ${MAX_SURETY_LOANS}`,
      [ctx.mbno],
    );
    const loans: Array<ReturnType<typeof toSuretyLoan>> = [];
    for (const r of rows) loans.push(toSuretyLoan(r, await this.paidOnTime(r)));
    return { asOf: await this.asOf(), loans };
  }

  /** null = cannot be said: nobody may be called late on an account the office still has to check. */
  private async paidOnTime(r: { mbno: string; caseno: string; loantype: string }): Promise<boolean | null> {
    try {
      const loan = await this.data.ownLoan({ mbno: r.mbno, deviceId: 0 }, r.loantype, r.caseno);
      if (loan.needsOfficeVisit) return null;
      const { schedule } = await this.loanQuery.getEmiScheduleFromMaster(r.caseno, { mbno: r.mbno, loantype: r.loantype });
      return !(schedule as any[]).some((x) => String(x.status).toUpperCase() === 'OVERDUE');
    } catch {
      return null;
    }
  }

  // ───────────── early closure ─────────────

  /** The quote of the desktop window Loan Early Closure with its options unticked. Nothing is booked or reserved. */
  async closureQuote(ctx: MemberCtx, loanType: string, caseNo: string, on?: string) {
    await this.flags.assertOn('closure');
    const loan = await this.data.ownLoan(ctx, loanType, caseNo);
    if (loan.status !== 'ACTIVE') throw new ConflictException({ statusCode: 409, code: 'LOAN_NOT_RUNNING', message: 'This loan is already finished' });
    if (loan.needsOfficeVisit) throw askOffice();
    if (await findPendingVoucherForLoan(this.ds, ctx.mbno, loan.caseNo)) {
      throw new ConflictException({ statusCode: 409, code: 'LOAN_ENTRY_WAITING', message: 'An entry on this loan is waiting at the office. Please try again when it is done.' });
    }
    const day = on ? await this.closureDay(ctx, loan, on) : await this.closureHold.defaultClosureDate();
    try {
      const q = await this.repayment.calculateEarlyClosure(loan.caseNo, day, 0, false, ctx.mbno, false, false, loan.loanType);
      return toClosureQuote(loan, q);
    } catch (e) {
      // The desktop's refusal names amounts and accounts; it is for the staff.
      if (e instanceof HttpException && e.getStatus() < 500) throw askOffice();
      throw e;
    }
  }

  private async closureDay(ctx: MemberCtx, loan: { caseNo: string; loanType: string }, on: string): Promise<Date> {
    const day = new Date(`${on}T00:00:00`);
    const refuse = () => new BadRequestException({ statusCode: 400, code: 'CLOSURE_DATE_NOT_ALLOWED', message: 'The amount cannot be worked out for this day' });
    if (Number.isNaN(day.getTime()) || dateOnly(day) !== on) throw refuse();
    try {
      await this.closureHold.assertClosureDateAllowed(day); // the desktop refuses a day after the working date
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() < 500) throw refuse();
      throw e;
    }
    // A day before the last payment would leave that payment out and show too much.
    const [last] = await this.ds.query(
      `SELECT to_char(GREATEST(MAX(lm.payment_date)::date, MAX(l.payment_date)::date), 'YYYY-MM-DD') AS day
         FROM loan_master lm LEFT JOIN loan_repayment_ledger l ON l.mbno = lm.mbno AND l.loancaseno = lm.loancaseno AND l.loantype = lm.loantype
        WHERE lm.mbno = $1::numeric AND lm.loancaseno = $2::numeric AND lm.loantype = $3`,
      [ctx.mbno, loan.caseNo, loan.loanType],
    );
    if (last?.day && on < last.day) throw refuse();
    return day;
  }

  // ───────────── how much can I borrow ─────────────

  /** The desktop's own rules (Loan Application). They do not use the salary, so nothing here can give it away. */
  async borrow(ctx: MemberCtx) {
    await this.flags.assertOn('borrow');
    const member = await getMemberStatus(this.ds, ctx.mbno);
    const open: Array<{ t: string }> = await this.ds.query(
      `SELECT DISTINCT UPPER(TRIM(loantype)) AS t FROM loan_pending WHERE mbno = $1::numeric AND flg_paid = 'N' AND COALESCE(application_kind, 'NEW') = 'NEW'`,
      [ctx.mbno],
    );
    const loans: Array<ReturnType<typeof borrowNo> | ReturnType<typeof borrowYes>> = [];
    for (const type of LOAN_TYPES) {
      if (member.retired) loans.push(borrowNo(type, 'RETIRED'));
      else if (open.some((o) => o.t === type)) loans.push(borrowNo(type, 'APPLICATION_OPEN'));
      else loans.push(await this.borrowOne(ctx.mbno, type));
    }
    return { asOf: await this.asOf(), loans };
  }

  private async borrowOne(mbno: string, type: (typeof LOAN_TYPES)[number]) {
    const check = (amount: number) => this.eligibility.checkEligibilityForPanel(mbno, amount, type, { countSanctionedNotPaid: true });
    const amount = largestLoan(await check(0));
    if (amount === null) return borrowNo(type, null);
    if (amount < 1) return borrowNo(type, type === 'ELN' ? 'NO_FREE_RD' : 'LIMIT_REACHED');
    const answer = await check(amount);
    return answer.isEligible ? borrowYes(type, answer) : borrowNo(type, null);
  }

  // ───────────── loan papers ─────────────

  /** Newest valid paper of each passed new agreement of this loan. First agreements are not stored, so they cannot be listed. */
  private async paperRows(ctx: MemberCtx, loanType: string, caseNo: string): Promise<any[]> {
    const loan = await this.data.ownLoan(ctx, loanType, caseNo);
    return this.ds.query(
      `SELECT DISTINCT ON (r.effective_date, r.id) d.id::text AS id, to_char(COALESCE(r.effective_date, r.application_date), 'YYYY-MM-DD') AS agreed_on, d.agreement_json AS agreement
         FROM loan_reagreement_documents d JOIN loan_reagreements r ON r.id = d.reagreement_id AND r.mbno = d.mbno
        WHERE d.mbno = $1::numeric AND d.new_loancaseno = $2::numeric AND r.loantype = $3 AND r.status = 'PASSED' AND d.voided_at IS NULL
          AND d.agreement_json->'member'->>'mbno' = $1::text
        ORDER BY r.effective_date DESC NULLS LAST, r.id DESC, d.issue_no DESC`,
      [ctx.mbno, loan.caseNo, loan.loanType],
    );
  }

  async papers(ctx: MemberCtx, loanType: string, caseNo: string) {
    await this.flags.assertOn('papers');
    return { papers: (await this.paperRows(ctx, loanType, caseNo)).map(toPaper) };
  }

  async paperPdf(ctx: MemberCtx, loanType: string, caseNo: string, id: string): Promise<{ pdf: Buffer; fileName: string }> {
    await this.flags.assertOn('papers');
    const row = (await this.paperRows(ctx, loanType, caseNo)).find((r) => r.id === id);
    if (!row) throw paperNotFound();
    const layout = memberCopyLayout(this.documents.buildLayout(forMemberCopy(row.agreement)));
    const pdf = await this.pdfGate.run(() => this.documents.renderPdf(layout, [], false));
    return { pdf, fileName: `new-agreement-${row.agreed_on ?? id}.pdf` };
  }
}
