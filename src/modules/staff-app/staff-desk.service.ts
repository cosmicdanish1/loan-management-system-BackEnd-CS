import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SaakhScoreService } from '../admin/services/saakh-score.service';
import { GroupInsuranceService } from '../group-insurance/group-insurance.service';
import { LoanEligibilityService } from '../loan/services-v2/loan-eligibility.service';
import { MemberLedgerService } from '../member-ledger/member-ledger.service';
import { MemberStatusService, StatusCategory } from '../member-status/member-status.service';
import { DashboardSummaryService } from '../notice/services/dashboard-summary.service';
import { NoticeService, NoticeViewer } from '../notice/services/notice.service';
import { NotificationCentreService } from '../notification-centre/notification-centre.service';

/** The whole number of a query value, or the fallback when it is left out. */
export function wholeNumber(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(n >= min && n <= max)) throw new BadRequestException(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** A real yyyy-mm-dd day. */
function day(value: unknown, name: string): string {
  const text = typeof value === 'string' ? value : '';
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== text) {
    throw new BadRequestException(`${name} must be a date, yyyy-mm-dd`);
  }
  return text;
}

const indiaDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Only the named fields that are there: nothing else of a desktop answer reaches a phone. */
const pick = (from: any, names: string[]) => Object.fromEntries(names.filter((n) => from?.[n] !== undefined).map((n) => [n, from[n]]));

const ELIGIBILITY_FIELDS = [
  'ruleApplies', 'isEligible', 'message', 'loanAmount', 'existingOutstanding', 'sanctionedNotPaid', 'totalExposure', 'maxLimit',
  'withinMaxLimit', 'rdPct', 'requiredRd', 'currentRd', 'rdShortfall', 'sharePct', 'requiredShare', 'currentShare', 'shareShortfall',
  'shortfallMode', 'totalShortfall', 'netDisbursement', 'rdBacked', 'totalRd', 'lockedRd', 'freeRd', 'maxLoanAmount',
];

/**
 * ES-1273..1278: the Society Desk pages of the staff phone app. Only reads, and only through the services behind the desktop
 * windows, so both show the same figures. The answers follow docs/staff-app-api.md of the phone app.
 */
@Injectable()
export class StaffDeskService {
  private readonly logger = new Logger(StaffDeskService.name);

  constructor(
    private readonly db: DataSource,
    private readonly loanEligibility: LoanEligibilityService,
    private readonly saakhScore: SaakhScoreService,
    private readonly ledgers: MemberLedgerService,
    private readonly statuses: MemberStatusService,
    private readonly noticeBoard: NoticeService,
    private readonly notifications: NotificationCentreService,
    private readonly groupInsurance: GroupInsuranceService,
    private readonly summary: DashboardSummaryService,
  ) {}

  /** The member's number as the database writes it. Refused before anything is read about an unknown one. */
  async memberNo(value: string): Promise<string> {
    if (!/^\d{1,12}$/.test(value)) throw new BadRequestException('The member number must be a number.');
    const [row] = await this.db.query(`SELECT mbno::text AS no FROM member_master WHERE mbno = $1::numeric`, [value]);
    if (!row) throw new NotFoundException(`Member ${value} was not found.`);
    return row.no;
  }

  async eligibility(memberNo: string, loanType: unknown, amount: unknown) {
    const asked = Number(amount);
    const status = await this.loanEligibility.checkEligibilityForPanel(
      memberNo, Number.isFinite(asked) && asked > 0 ? asked : 0, String(loanType ?? ''), { countSanctionedNotPaid: true },
    );
    return pick(status, ELIGIBILITY_FIELDS);
  }

  async saakh(memberNo: string) {
    const score: any = await this.saakhScore.calculateSaakhScore(memberNo);
    return {
      mbno: memberNo,
      totalScore: score.totalScore,
      tier: score.tier,
      factors: (score.factors ?? []).map((f: any) => pick(f, ['name', 'score', 'maxScore', 'description', 'status'])),
      eligibility: pick(score.eligibility, ['eligible', 'recommendedAmount', 'recommendedTenure', 'reason']),
      improvementTips: score.improvementTips ?? [],
    };
  }

  /** The member's ledger, oldest first, for at most 12 months. */
  async ledger(memberNo: string, from: unknown, to: unknown) {
    const fromDate = day(from, 'from');
    const toDate = day(to, 'to');
    const days = (Date.parse(toDate) - Date.parse(fromDate)) / 86_400_000;
    if (days < 0 || days > 366) throw new BadRequestException('Choose at most 12 months, from the earlier date to the later one.');
    const report = await this.ledgers.getMemberDetailLedgerReport({ memberNumber: memberNo, fromDate, toDate } as any);
    const entries = report.entries
      .map((e: any) => ({
        date: indiaDay.format(new Date(e.date)),
        accountHead: e.accountHead,
        voucherNo: String(e.voucherNo ?? ''),
        particulars: e.particulars ?? '',
        debit: e.debit,
        credit: e.credit,
        code: e.code,
      }))
      .sort((a, b) => a.date.localeCompare(b.date)); // the report groups by account head; the sort keeps that order within a day
    return { fromDate, toDate, entries, totalDebits: report.totalDebits, totalCredits: report.totalCredits };
  }

  async status(memberNo: string) {
    const info: any = await this.statuses.check(memberNo);
    return pick(info, ['memberNo', 'active', 'retirementDate', 'retired']);
  }

  async notices(viewer: NoticeViewer) {
    const rows: any[] = await this.noticeBoard.findAll(viewer);
    return rows.map((n) => pick(n, ['id', 'title', 'message', 'type', 'postedBy', 'isPrivate', 'isImportant', 'createdAt']));
  }

  async alerts(username: string, limit: unknown) {
    const found = await this.notifications.list(username, { status: 'open', limit: wholeNumber(limit, 'limit', 100, 1, 200) });
    return {
      total: found.total,
      rows: found.rows.map((r: any) => pick(r, ['id', 'severity', 'title', 'body', 'memberNo', 'memberName', 'createdAt'])),
    };
  }

  async retiring(category: unknown, months: unknown) {
    const found = await this.statuses.list({
      category: category as StatusCategory, months: wholeNumber(months, 'months', 12, 1, 120), limit: 200, offset: 0,
    });
    return {
      total: found.total,
      rows: found.rows.map((r: any) => pick(r, ['memberNo', 'name', 'officeName', 'retirementDate', 'rdBalance', 'loanBalance'])),
    };
  }

  async insurance() {
    const context = await this.groupInsurance.context();
    return {
      currentYearcode: context.currentYearcode,
      years: context.years.map((y: any) => ({
        yearcode: y.yearcode,
        label: y.label,
        run: y.run ? pick(y.run, ['lumpSum', 'perMemberAmount', 'chargedMembers', 'totalCharged', 'postingDate', 'voucherNo']) : null,
      })),
    };
  }

  async figures() {
    const [all, cash] = await Promise.all([
      this.summary.getSummary(),
      this.summary.getCashTrend(7).catch((e: Error) => {
        this.logger.warn(`Cash figures not available: ${e.message}`);
        return [];
      }),
    ]);
    return {
      deposits: all.deposits && pick(all.deposits, ['shares', 'compulsory', 'savings']),
      applications: all.applications,
      members: all.members,
      demand: all.demand,
      rdDues: all.rdDues,
      cash: cash.map((c: any) => pick(c, ['date', 'receipts', 'payments', 'closing'])),
    };
  }
}
