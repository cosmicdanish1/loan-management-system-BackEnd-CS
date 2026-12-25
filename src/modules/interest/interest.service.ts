import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException, Inject, forwardRef, OnModuleInit, Optional } from '@nestjs/common';
import { RdFinancialYearClosingService } from '../rd/services/rd-financial-year-closing.service';
import { GroupInsuranceService } from '../group-insurance/group-insurance.service';
import { lockLedgerIds, lockNextId } from '../shared/utils/ledger-lock';
import { ensureVoucherAuditTable } from '../shared/utils/voucher-audit';
import { AuditLogService } from '../../common/logging/audit.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, Between } from 'typeorm';
import { InterestMaster, InterestPaid, Ledger } from './entities';
import { MemberMaster } from '../member/entities/member-master.entity';
import {
  UpdateSavingInterestDto,
  InterestCalculationResultDto,
  InterestRunSummaryDto,
  InterestHistoryDto,
} from './dto';
import { SystemConfigService } from '../admin/services/system-config.service';
import { FundsMaster } from '../admin/entities/funds-master.entity';
import { validateDoubleEntry } from '../shared/utils/ledger-validation';
import { generateVoucherNo } from '../shared/utils/voucher-utils';
import { assertSbEnabled } from '../shared/utils/sb-feature';
import { getWorkingDateText, systemDateText, assertPostingDateOpen, postingDateAsDate, resolvePostingDate } from '../shared/utils/posting-date';
import { formatDateForDB } from '../shared/utils/date-utils';

/**
 * ES-457: the expense head the interest paid on savings is debited to. The legacy has no savings accounts and so no such
 * head (checked in the legacy MS SQL head master: only E1026 interest on compulsory deposit and E1027 interest on
 * security deposit exist), so one is created, found by its name so it survives a re-load of the head master.
 */
const SB_INTEREST_EXPENSE_HEAD_NAME = 'INTEREST PAID ON SAVINGS DEPOSIT';

/** Longest period one interest run may cover */
const MAX_INTEREST_PERIOD_DAYS = 365;
const MAX_INTEREST_RATE = 50;

/**
 * RD and CD are one deposit, and the legacy credited its interest once a year, at year end: DR E1026 (INTT ON COMPULSORY
 * DEPOSIT) / CR L1004 per member. That journal belongs to RD/CD Financial Year Closing, which calculates it with the
 * RD/CD engine. This generic period run used to credit RD to A1002 (REGULAR LOAN) and later L1004 with a placeholder
 * expense head; it no longer accepts the RD type at all, so RD/CD interest can only be posted the legacy way.
 */
/** The account types an interest run can be made for here (RD/CD have their own yearly closing) */
export const INTEREST_ACCOUNT_TYPES = ['SB', 'FD'];

function assertSbTypeEnabled(accountType: string | undefined): void {
  if (String(accountType ?? 'SB').trim().toUpperCase() === 'SB') assertSbEnabled();
}

function assertNotRdCd(accountType: string | undefined): void {
  const t = String(accountType ?? '').trim().toUpperCase();
  if (t === 'RD' || t === 'CD' || t === 'RD/CD' || t === 'RECURRING DEPOSIT') {
    throw new BadRequestException(
      'RD/CD interest is calculated and credited once a year in RD/CD Financial Year Closing, not here. Use that window.',
    );
  }
}

/**
 * The one rule set for an interest run, shared by the validate call and the real run.
 * Returns the first problem as a message, or null when the dates and the rate are acceptable.
 */
function interestParameterProblem(dto: { fromDate: any; toDate: any; interestRate: any }): string | null {
  const fromDate = new Date(dto.fromDate);
  const toDate = new Date(dto.toDate);
  if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) return 'From date and to date must be valid dates';
  if (fromDate >= toDate) return 'From date must be before to date';
  const days = (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24);
  if (days > MAX_INTEREST_PERIOD_DAYS) return `Interest period cannot exceed ${MAX_INTEREST_PERIOD_DAYS} days`;
  const rate = typeof dto.interestRate === 'string' && dto.interestRate.trim() === '' ? NaN : Number(dto.interestRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > MAX_INTEREST_RATE) return `Interest rate must be a number between 0% and ${MAX_INTEREST_RATE}%`;
  return null;
}

/** ES-1301 */
interface YearlyFundRun {
  state: 'running' | 'done' | 'failed';
  by: string;
  startedAt: string;
  finishedAt: string | null;
  result: Omit<InterestRunSummaryDto, 'memberCalculations'> | null;
  error: string | null;
}
export type YearlyFundStatus = { state: 'idle' } | (YearlyFundRun & { members: { total: number; done: number; failed: number } | null });

@Injectable()
export class InterestService implements OnModuleInit {
  private readonly logger = new Logger(InterestService.name);

  /** ES-365: widen interestpaid.account_number (was numeric(9); member numbers can have 10 digits). Idempotent, runs on every start. */
  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.query(
        `DO $$ BEGIN
           IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'interestpaid' AND column_name = 'account_number'
                      AND COALESCE(numeric_precision, 0) < 18) THEN
             ALTER TABLE interestpaid ALTER COLUMN account_number TYPE numeric(18,0);
           END IF;
         END $$;`,
      );
    } catch (e: any) {
      this.logger.warn(`interestpaid.account_number widening skipped: ${e?.message ?? e}`);
    }
    // ES-754: interestmaster had no key at all (id nullable, no index), so the same interest period could be stored
    // twice if the overlap check in updateSavingInterest were ever bypassed. The database now refuses it too.
    // Idempotent; if old duplicate rows exist the index is skipped and a warning says so (nothing is deleted).
    try {
      await this.dataSource.query(`CREATE UNIQUE INDEX IF NOT EXISTS ux_interestmaster_id ON interestmaster (id)`);
    } catch (e: any) {
      this.logger.warn(`interestmaster unique index ux_interestmaster_id skipped (duplicate rows?): ${e?.message ?? e}`);
    }
    // ES-866: the second index (inttype, frdt, todt) is gone. A run for ONE member and a run for another member of the same
    // period are both legal now (the overlap check works per member, see findOverlappingRun), and interestmaster has no
    // member column, so that index would refuse the second one. The advisory lock + the overlap check guard the period.
    try {
      await this.dataSource.query(`DROP INDEX IF EXISTS ux_interestmaster_type_period`);
    } catch (e: any) {
      this.logger.warn(`could not drop ux_interestmaster_type_period: ${e?.message ?? e}`);
    }
  }

  /**
   * ES-866: the earlier run of this type that overlaps the period AND matters for this run, or null.
   * A run for all members is stopped by any overlapping run. A run for ONE member is stopped only by an overlapping run
   * that paid THAT member, so one member's run no longer locks the period for everyone else. A run with no payment rows at
   * all (old data) cannot say whom it paid, so it stops everybody, as before.
   */
  private async findOverlappingRun(manager: any, accountTypeCode: string, fromDate: Date, toDate: Date, memberNo?: string): Promise<{ id: any; reason: string } | null> {
    const rows: Array<{ id: any; has_rows?: boolean; paid_member?: boolean }> = await manager.query(
      `SELECT im.id,
              EXISTS (SELECT 1 FROM interestpaid ip WHERE ip.id = im.id) AS has_rows,
              EXISTS (SELECT 1 FROM interestpaid ip WHERE ip.id = im.id AND ip.mbno::text = $4) AS paid_member
         FROM interestmaster im WHERE im.inttype = $1 AND im.frdt <= $2 AND im.todt >= $3 ORDER BY im.id`,
      [accountTypeCode, toDate, fromDate, memberNo === undefined || memberNo === null || String(memberNo) === '' ? null : String(memberNo)],
    );
    for (const r of rows) {
      if (memberNo === undefined || memberNo === null || String(memberNo) === '') return { id: r.id, reason: 'all' };
      if (!r.has_rows) return { id: r.id, reason: 'unknown' };
      if (r.paid_member) return { id: r.id, reason: 'member' };
    }
    return null;
  }

  constructor(
    @InjectRepository(InterestMaster)
    private readonly interestMasterRepository: Repository<InterestMaster>,
    @InjectRepository(InterestPaid)
    private readonly interestPaidRepository: Repository<InterestPaid>,
    @InjectRepository(Ledger)
    private readonly ledgerRepository: Repository<Ledger>,
    @InjectRepository(MemberMaster)
    private readonly memberMasterRepository: Repository<MemberMaster>,
    @InjectRepository(FundsMaster)
    private readonly fundsRepository: Repository<FundsMaster>,
    private readonly systemConfigService: SystemConfigService,
    private readonly dataSource: DataSource,
    @Optional() private readonly rdClosing?: RdFinancialYearClosingService,
    @Optional() private readonly groupInsurance?: GroupInsuranceService,
  ) { }

  /**
   * Calculate and update saving interest for all eligible members
   */
  async updateSavingInterest(dto: UpdateSavingInterestDto): Promise<InterestRunSummaryDto> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      this.logger.log(`Starting interest calculation for period ${dto.fromDate} to ${dto.toDate}`);

      // Validate dates and rate (same rules as validateInterestParameters)
      const problem = interestParameterProblem(dto);
      if (problem) throw new BadRequestException(problem);
      const fromDate = new Date(dto.fromDate);
      const toDate = new Date(dto.toDate);

      // BUG FIX 53: this was an exact 3-column match (fromDate, toDate, intType),
      // despite the error message claiming "or dates overlap" — Jan 1-31 then
      // Jan 1-Feb 28 would both post, double-crediting the overlapping days. Now a
      // real overlap check: any existing run of the same type whose range intersects
      // the requested one blocks it.
      const accountTypeCode = dto.accountType || 'SB';
      assertNotRdCd(accountTypeCode);
      assertSbTypeEnabled(accountTypeCode);
      // ES-865: the ledger legs are dated the period end, so that date must be an open day (not Day-End closed, not in a
      // closed financial year) and must not lie after the working date (interest cannot be paid for days not yet reached).
      const workingDay = (await resolvePostingDate(queryRunner.manager, 'INTEREST_CALC_POST')).date;
      if (String(dto.toDate).slice(0, 10) > workingDay) {
        throw new BadRequestException(`The period end ${String(dto.toDate).slice(0, 10)} is after the working date ${workingDay}. Interest can only be posted up to the working date.`);
      }
      await assertPostingDateOpen(queryRunner.manager, toDate);
      // Take the lock for this account type BEFORE the overlap check: two runs started at the same moment
      // would otherwise both see "no overlap" and both post the same period (released at commit/rollback).
      await queryRunner.manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`interest_run:${accountTypeCode}`]);
      const overlapping = await this.findOverlappingRun(queryRunner.manager, accountTypeCode, fromDate, toDate, dto.memberNo);
      if (overlapping) {
        throw new BadRequestException(
          overlapping.reason === 'member'
            ? `Interest has already been calculated for member ${dto.memberNo} for this period or dates overlap with an earlier run (run ${overlapping.id}). Reverse that run first if it was wrong.`
            : 'Interest has already been calculated for this period or dates overlap with existing records');
      }

      // Get all eligible members (active members), optionally filtered to one member
      const allMembers = await this.getEligibleMembers();
      const eligibleMembers = dto.memberNo
        ? allMembers.filter(m => m.mbno === dto.memberNo)
        : allMembers;
      this.logger.log(`Found ${eligibleMembers.length} eligible members`);

      // BUG FIX 53: the old generateVoucherNumber() queried a table/column that don't
      // exist at all (`interest_paid`/`voucher_number` vs the real `interestpaid`/
      // `vchrno`) — confirmed live, every post crashed with "relation does not exist"
      // before anything else ran. Also produced a 10-char format ("INT2026001") against
      // a varchar(6) column. Reusing the same voucher generator used successfully
      // throughout the rest of the app (format e.g. "J00042", fits varchar(6) exactly).
      const voucherNumber = dto.voucherNumber || await generateVoucherNo(queryRunner.manager, 'J');

      // BUG FIX 53: interestmaster.id has no real DB sequence (see entity fix) —
      // must be generated explicitly before save.
      const interestMasterId = await this.getNextId(queryRunner.manager, 'interestmaster', 'id');
      const interestMaster = await queryRunner.manager.save(InterestMaster, {
        id: interestMasterId,
        intType: accountTypeCode,
        fromDate: fromDate,
        toDate: toDate,
        rate: dto.interestRate,
      });

      const memberCalculations: InterestCalculationResultDto[] = [];
      let totalInterestAmount = 0;

      // ES-457: one expense head for the whole run - the one the caller names, else the savings-interest head
      const expenseHead = dto.expenseHeadCode
        || (accountTypeCode === 'SB' ? await this.ensureSavingsInterestExpenseHead(queryRunner.manager) : undefined);

      // ES-615: the "paid on" stamps of the run are the Day-End working date (or today when Day End > Date settings says so),
      // not the PC clock. (The ledger legs keep the period-end date, ES-457.)
      const runDay = (await resolvePostingDate(queryRunner.manager, 'INTEREST_CALC_POST')).date;

      // Calculate interest for each member
      for (const member of eligibleMembers) {
        try {
          const calculation = await this.calculateMemberInterest(
            member,
            fromDate,
            toDate,
            dto.interestRate,
            queryRunner.manager,
            accountTypeCode,
          );

          if (calculation.interestAmount > 0) {
            // BUG FIX 53: interestpaid.rowid is NOT NULL with no default (see entity
            // fix) — must be generated explicitly.
            const rowId = await this.getNextId(queryRunner.manager, 'interestpaid', 'rowid');
            // BUG FIX: payDate was never set (nothing anywhere in the codebase
            // ever writes it after this insert either — confirmed by search, not
            // a two-phase "set on payment" design). The Interest List report
            // filters by `EXTRACT(YEAR FROM paydate)`, so every posted interest
            // record was permanently invisible to that report. `post: 'Y'` is
            // already set unconditionally at insert time, so this row is
            // considered fully posted here — payDate should be too.
            await queryRunner.manager.save(InterestPaid, {
              id: interestMaster.id.toString(),
              rowId,
              mbno: member.mbno,
              wrno: voucherNumber,
              openingBalance: calculation.openingBalance,
              totalDebit: calculation.totalDebit,
              totalCredit: calculation.totalCredit,
              closingBalance: calculation.closingBalance,
              amount: calculation.averageBalance,
              interest: calculation.interestAmount,
              post: 'Y',
              paid: 'N',
              payDate: postingDateAsDate(runDay),
              voucherNumber: voucherNumber,
              accountNumber: calculation.accountNumber,
            });

            // BUG FIX 53: A1001 ("CASH IN HAND", confirmed live)/A1002 ("REGULAR LOAN")/
            // A1003 (doesn't exist) are all confirmed-wrong for their purpose here — same
            // class of gap as SB's missing A001 elsewhere this session (no real "member
            // savings/RD/FD interest liability" head exists in headmaster to point at
            // instead). Now honors dto.accountHead if the frontend supplies one (already
            // wired, just previously ignored — same one-place-fixable pattern used for
            // FD's headCode), falling back to the same flagged-wrong defaults only when
            // none is given.
            // ES-121: A1001 is CASH IN HAND and A1002 is REGULAR LOAN, so interest must never be credited to them.
            // SB interest goes to the member savings head A001 (the head SB opening and the Day Book use) and RD
            // interest to L1004 (the head RD instalments are posted under). FD is on hold and keeps its placeholder.
            // RD/CD is not here any more (ES-121): its interest is a yearly journal in RD/CD Financial Year Closing
            // (DR E1026 / CR L1004), exactly as the legacy posted it; this run refuses the RD type (assertNotRdCd).
            const GL_CREDIT_HEAD_MAP: Record<string, string> = {
              'SB': 'A001',
              'FD': 'A1003',
            };
            const glHead = dto.accountHead || GL_CREDIT_HEAD_MAP[accountTypeCode] || 'A001';

            await this.createInterestLedgerEntry(
              member,
              calculation,
              voucherNumber,
              dto.narration || `Interest credited for period ${dto.fromDate} to ${dto.toDate}`,
              queryRunner.manager,
              glHead,
              accountTypeCode,
              expenseHead,
              toDate,
            );

            // BUG FIX 53: FD interest read fdmaster.intpaid to avoid double-counting
            // (calculateMemberFDInterest computes interest-since-deposit minus intpaid),
            // but posting only ever updated `interestamount` — intpaid itself never
            // moved, so every subsequent run recomputed and reposted the exact same
            // since-inception interest again. Also, this used to apply the member's
            // *combined* interestAmount to every one of their FD rows, over-crediting
            // any member with more than one FD account (confirmed live) — now applies
            // each account's own share via the breakdown from calculateMemberFDInterest.
            if (accountTypeCode === 'FD') {
              const breakdown = (calculation as any).fdAccountBreakdown as { accountNumber: string; netInterest: number }[] | undefined;
              for (const fd of breakdown || []) {
                if (fd.netInterest <= 0) continue;
                await queryRunner.manager.query(
                  `UPDATE fdmaster SET interestamount = COALESCE(interestamount, 0) + $1,
                          intpaid = COALESCE(intpaid, 0) + $1,
                          lastintpaydate = $4::date
                   WHERE mbno = $2 AND account_number = $3 AND fdrdflag = 'F'`,
                  [fd.netInterest, member.mbno, fd.accountNumber, runDay]
                );
              }
            }

            // ES-366: the ledger got the interest credit but sbmaster.balance (read by passbook, statement and
            // dashboard) did not. Add it in the same transaction; if the account row is missing, abort the run.
            if (accountTypeCode === 'SB') {
              const upd = await queryRunner.manager.query(
                `UPDATE sbmaster SET balance = COALESCE(balance, 0) + $1 WHERE mbno::text = $2::text RETURNING mbno`,
                [calculation.interestAmount, String(member.mbno)],
              );
              if (!upd || upd.length === 0) {
                throw new Error(`Saving account row not found for member ${member.mbno}; cannot add interest to balance`);
              }
            }

            memberCalculations.push(calculation);
            totalInterestAmount += calculation.interestAmount;
          }
        } catch (error) {
          // One member's failure stops the whole run (the outer catch rolls everything back): carrying on would
          // post the run and leave this member silently without interest while the period is marked as done.
          this.logger.error(`Error calculating interest for member ${member.mbno}:`, error);
          throw new Error(`Interest calculation failed for member ${member.mbno}: ${(error as any)?.message ?? error}`);
        }
      }

      // BUG FIX 53: this built its own CR/DR pairs from each calculation's own
      // interestAmount (`[{CR, amount}, {DR, amount}]` from the same number) — that's
      // mathematically incapable of ever failing, regardless of what was actually
      // written to the ledger. Reading back the real rows just inserted (by
      // voucherNumber, within this same transaction) actually verifies something.
      // A run that pays nobody must not book the period: the catch below rolls back the interestmaster row and the
      // voucher number, so the period stays open for a later run once accounts exist. (ES-329)
      if (memberCalculations.length === 0) {
        throw new BadRequestException(
          'No account earned interest for this period, so nothing was posted. The period stays open for a later run.',
        );
      }

      const ledgerCheck = await queryRunner.manager.query(
        `SELECT trans_type, SUM(trans_amt::numeric) as total FROM ledger WHERE receipt_vchr_no = $1 GROUP BY trans_type`,
        [voucherNumber]
      );
      const drTotal = parseFloat(ledgerCheck.find((r: any) => r.trans_type === 'DR')?.total || '0');
      const crTotal = parseFloat(ledgerCheck.find((r: any) => r.trans_type === 'CR')?.total || '0');
      const validation = validateDoubleEntry([
        { transType: 'DR', amount: drTotal },
        { transType: 'CR', amount: crTotal },
      ]);
      if (!validation.valid) {
        throw new BadRequestException(
          `Double-entry validation failed: DR=${validation.drTotal}, CR=${validation.crTotal}, diff=${validation.difference}`
        );
      }

      // ES-866: a voucher header for the run (the ledger legs carried a voucher number with no vouchers row)
      await lockNextId(queryRunner.manager, 'vouchers', 'id');
      const vid = Number((await queryRunner.manager.query(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM vouchers`))[0].n);
      await queryRunner.manager.query(
        `INSERT INTO vouchers (id, "voucherNumber", "voucherDate", "voucherType", "totalAmount", description, "payeeName", status, remarks, "createdAt")
         VALUES ($1, $2, $3::date, 'JOURNAL', $4, $5, '', 'POSTED', 'INTEREST_RUN', NOW())`,
        [vid, voucherNumber, String(dto.toDate).slice(0, 10), Math.round(totalInterestAmount * 100) / 100,
          `Interest ${accountTypeCode} ${String(dto.fromDate).slice(0, 10)} to ${String(dto.toDate).slice(0, 10)}`.slice(0, 250)],
      );

      await queryRunner.commitTransaction();

      this.logger.log(`Interest calculation completed. Total amount: ${totalInterestAmount}`);

      // Auto-queue interest notification for each member
      try {
        const { autoQueueNotification } = require('../shared/utils/auto-notify');
        for (const calc of memberCalculations) {
          if (calc.interestAmount > 0) {
            autoQueueNotification(this.dataSource, String(calc.memberNumber),
              `Interest of ₹${calc.interestAmount.toLocaleString('en-IN')} credited to your ${accountTypeCode} account for period ${dto.fromDate} to ${dto.toDate}. — FIBE Credit Society`,
              'INTEREST_CREDITED'
            ).catch(() => {});
          }
        }
      } catch {}

      return {
        totalMembers: memberCalculations.length,
        totalInterestAmount,
        fromDate: dto.fromDate,
        toDate: dto.toDate,
        interestRate: dto.interestRate,
        voucherNumber,
        calculationDate: new Date().toISOString(),
        memberCalculations,
      };

    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error('Interest calculation failed:', error);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * ES-866: reverse an interest run that was wrong. Until now a posted run was permanent (nothing could undo it).
   *
   * Books: every ledger leg of the run's voucher is posted again the other way round under a NEW voucher (a contra entry,
   * dated the working day), so the original stays visible. For SB the same interest is taken back off sbmaster.balance
   * (refused when a member has already spent it). The run's interestpaid / interestmaster rows are removed so the period
   * can be run again, and a copy of everything removed goes to voucher_reversal_audit with the reason and the user.
   *
   * Refused when: the type is FD (on hold, its interest also moves fdmaster), the run is not found, a LATER run of the same
   * type has already paid one of the same members (reverse that one first, its opening balances include this interest), or
   * the working day is closed. Whole run or nothing, one transaction.
   */
  async reverseInterestRun(
    dto: { interestId?: number | string; voucherNumber?: string; reason?: string },
    username: string = 'SYSTEM',
  ): Promise<{ reversedRunId: number; originalVoucher: string; reversalVoucher: string; members: number; totalInterest: number }> {
    const reason = String(dto?.reason ?? '').trim();
    if (reason.length < 5) throw new BadRequestException('Give the reason for reversing this interest run (at least 5 characters).');
    if ((dto?.interestId === undefined || dto.interestId === null || String(dto.interestId).trim() === '') && !String(dto?.voucherNumber ?? '').trim()) {
      throw new BadRequestException('Give the interest run id or its voucher number.');
    }
    await ensureVoucherAuditTable(this.dataSource); // outside the transaction so the DDL commits on its own
    const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const m = queryRunner.manager;
      let runId = dto.interestId !== undefined && dto.interestId !== null && String(dto.interestId).trim() !== '' ? Number(dto.interestId) : NaN;
      if (dto.interestId !== undefined && dto.interestId !== null && String(dto.interestId).trim() !== '' && !Number.isInteger(runId)) {
        throw new BadRequestException('The interest run id must be a whole number.');
      }
      if (!Number.isInteger(runId)) {
        const byVoucher = await m.query(`SELECT id FROM interestpaid WHERE vchrno = $1 LIMIT 1`, [String(dto.voucherNumber).trim()]);
        if (byVoucher.length === 0) throw new NotFoundException(`No interest run was posted under voucher ${String(dto.voucherNumber).trim()}.`);
        runId = Number(byVoucher[0].id);
      }
      const runs = await m.query(`SELECT id, inttype, frdt, todt, rate FROM interestmaster WHERE id = $1`, [runId]);
      if (runs.length === 0) throw new NotFoundException(`Interest run ${runId} was not found (it may already be reversed).`);
      const run = runs[0];
      const type = String(run.inttype);
      if (type === 'FD') throw new BadRequestException('A Fixed Deposit interest run cannot be reversed here: FD is on hold and its interest also moves the FD accounts.');

      // the same lock a run takes, so a run and its reversal never interleave
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`interest_run:${type}`]);

      const paid: Array<{ mbno: any; interest: any; vchrno: string; account_number: any }> = await m.query(
        `SELECT mbno, interest, vchrno, account_number FROM interestpaid WHERE id = $1 ORDER BY rowid`, [runId]);
      if (paid.length === 0) throw new BadRequestException(`Interest run ${runId} has no payment rows, so there is nothing to reverse.`);
      const vouchers = [...new Set(paid.map((p) => String(p.vchrno)))];
      const memberNos = paid.map((p) => String(p.mbno));

      const later = await m.query(
        `SELECT DISTINCT im.id FROM interestmaster im JOIN interestpaid ip ON ip.id = im.id
          WHERE im.inttype = $1 AND im.id > $2 AND ip.mbno::text = ANY($3::text[]) ORDER BY im.id LIMIT 1`,
        [type, runId, memberNos],
      );
      if (later.length > 0) {
        throw new BadRequestException(`A later interest run (${later[0].id}) has already paid some of the same members. Reverse that run first: its balances include this interest.`);
      }

      const posting = await resolvePostingDate(m, 'INTEREST_CALC_POST');
      await assertPostingDateOpen(m, posting.date);

      const legs: any[] = await m.query(
        `SELECT trans_type, code, mbno, acc_no, acc_type, trans_amt, receipt_vchr_no, narration FROM ledger
          WHERE receipt_vchr_no = ANY($1::text[]) AND vchr_type = 'IN' AND trans_type IN ('CR','DR') ORDER BY trans_no`,
        [vouchers],
      );
      if (legs.length === 0) throw new BadRequestException(`The ledger legs of interest run ${runId} (voucher ${vouchers.join(', ')}) were not found, so nothing can be reversed.`);

      // SB: take the interest back off the savings balance, but never below zero
      if (type === 'SB') {
        const short: string[] = [];
        for (const p of paid) {
          const row = await m.query(`SELECT balance FROM sbmaster WHERE mbno::text = $1::text FOR UPDATE`, [String(p.mbno)]);
          if (row.length === 0 || Number(row[0].balance) + 1e-9 < Number(p.interest)) short.push(String(p.mbno));
        }
        if (short.length > 0) {
          throw new BadRequestException(`The run cannot be reversed: member(s) ${short.slice(0, 10).join(', ')}${short.length > 10 ? ` and ${short.length - 10} more` : ''} no longer have the interest in their saving balance.`);
        }
        for (const p of paid) {
          await m.query(`UPDATE sbmaster SET balance = COALESCE(balance, 0) - $1 WHERE mbno::text = $2::text`, [round2(Number(p.interest)), String(p.mbno)]);
        }
      }

      // the contra voucher: every leg the other way round
      const reversalVoucher = await generateVoucherNo(m, 'J');
      await lockLedgerIds(m);
      const ids = await m.query(`SELECT COALESCE(MAX(trans_no), 0) + 1 AS next_no, COALESCE(MAX(ledgerid), 0) + 1 AS next_ledger_id FROM ledger`);
      let transNo = Number(ids[0].next_no); let ledgerId = Number(ids[0].next_ledger_id);
      const day = postingDateAsDate(posting.date);
      for (const leg of legs) {
        await m.query(
          `INSERT INTO ledger (trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type, trans_amt, receipt_vchr_no, vchr_type, modeofpay, pl_balance, narration, username, ledgerid)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'IN', 'T', 0, $10, $11, $12)`,
          [transNo++, day, leg.trans_type === 'CR' ? 'DR' : 'CR', leg.code, leg.mbno, leg.acc_no, leg.acc_type, leg.trans_amt, reversalVoucher,
            `REVERSAL of ${leg.receipt_vchr_no}: ${reason}`.slice(0, 500), String(username).slice(0, 50), ledgerId++],
        );
      }
      const totalInterest = round2(paid.reduce((t, p) => t + Number(p.interest), 0));

      // header for the contra voucher, and the original header marked reversed
      await lockNextId(m, 'vouchers', 'id');
      const vid = Number((await m.query(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM vouchers`))[0].n);
      await m.query(
        `INSERT INTO vouchers (id, "voucherNumber", "voucherDate", "voucherType", "totalAmount", description, "payeeName", status, remarks, "createdAt")
         VALUES ($1, $2, $3::date, 'JOURNAL', $4, $5, '', 'POSTED', 'INTEREST_RUN_REVERSAL', NOW())`,
        [vid, reversalVoucher, posting.date, totalInterest, `Reversal of interest run ${runId} (${vouchers.join(', ')})`.slice(0, 250)],
      );
      await m.query(`UPDATE vouchers SET status = 'REVERSED' WHERE "voucherNumber" = ANY($1::text[]) AND remarks = 'INTEREST_RUN'`, [vouchers]);

      // evidence first, then the run is removed so the period can be run again
      await m.query(
        `INSERT INTO voucher_reversal_audit (voucher_no, voucher_type, voucher_date, total_amount, reversed_by, reason, snapshot, action)
         VALUES ($1, 'INTEREST', $2::date, $3, $4, $5, $6::jsonb, 'REVERSED')`,
        [vouchers.join(',').slice(0, 40), run.todt, totalInterest, String(username).slice(0, 100), reason,
          JSON.stringify({ run, paid, ledgerLegs: legs, reversalVoucher })],
      );
      await m.query(`DELETE FROM interestpaid WHERE id = $1`, [runId]);
      await m.query(`DELETE FROM interestmaster WHERE id = $1`, [runId]);

      await queryRunner.commitTransaction();
      AuditLogService.record('INTEREST_REVERSED', String(username), `Interest run ${runId} (${type}, voucher ${vouchers.join(', ')}) reversed by ${reversalVoucher}: ${reason.slice(0, 200)}`);
      return { reversedRunId: runId, originalVoucher: vouchers.join(', '), reversalVoucher, members: paid.length, totalInterest };
    } catch (error) {
      try { await queryRunner.rollbackTransaction(); } catch { /* the original error is the one to report */ }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Get eligible members for interest calculation
   */
  private async getEligibleMembers(): Promise<MemberMaster[]> {
    return this.memberMasterRepository.find({
      where: {
        isactive: 'Y'
      },
      order: {
        mbno: 'ASC',
      },
    });
  }

  /**
   * Get opening balance for a member as of a specific date
   * BUG FIX 53: this read `ledger.pl_balance` (the entity's `balance` field) off the
   * single most-recent prior transaction row — but pl_balance is a column nothing in
   * this codebase actually maintains as a running balance (confirmed live: every SB
   * ledger row has pl_balance = 0.0000). This meant opening balance was always ₹0,
   * regardless of real account activity — measured live impact: running interest
   * monthly instead of annually underpaid members by ~90.6%, since each month's
   * "opening balance" reset to zero instead of carrying forward. Rewritten to sum
   * every CR/DR transaction before the period start, matching the pattern already
   * used correctly by calculateMemberRDInterest in this same file.
   */
  private async getOpeningBalance(memberNo: string, date: Date, manager: any, accountType: string = 'SB'): Promise<number> {
    const result = await manager.query(
      `SELECT COALESCE(SUM(CASE WHEN trans_type = 'CR' THEN trans_amt::numeric ELSE -trans_amt::numeric END), 0) as bal
       FROM ledger WHERE mbno = $1 AND acc_type = $2 AND trans_date < $3`,
      [memberNo, accountType, date]
    );
    return parseFloat(result[0]?.bal) || 0;
  }

  /**
   * Calculate interest for a specific member — dispatches to FD/RD/SB-specific logic
   */
  private async calculateMemberInterest(
    member: MemberMaster,
    fromDate: Date,
    toDate: Date,
    annualRate: number,
    manager: any,
    accountType: string = 'SB',
  ): Promise<InterestCalculationResultDto> {
    if (accountType === 'FD') {
      return this.calculateMemberFDInterest(member, fromDate, toDate, annualRate, manager);
    }
    if (accountType === 'RD') {
      return this.calculateMemberRDInterest(member, fromDate, toDate, annualRate, manager);
    }

    // SB: daily product method (existing logic)
    const openingBalance = await this.getOpeningBalance(member.mbno, fromDate, manager, accountType);

    const transactions = await manager.find(Ledger, {
      where: {
        memberNumber: member.mbno,
        accountType: accountType,
        transactionDate: Between(fromDate, toDate),
      },
      order: {
        transactionDate: 'ASC',
        transactionNumber: 'ASC',
      },
    });

    const dailyBalances = this.calculateDailyBalances(transactions, fromDate, toDate, openingBalance);

    const sumOfBalances = dailyBalances.reduce((sum, day) => sum + day.balance, 0);
    const dayCount = dailyBalances.length;
    const dailyRate = annualRate / 100 / 365;
    // an overdrawn (negative) account never earns negative interest
    const interestAmount = Math.max(0, Math.round(sumOfBalances * dailyRate * 100) / 100);
    const averageBalance = dayCount > 0 ? sumOfBalances / dayCount : 0;

    let totalDebit = 0;
    let totalCredit = 0;
    transactions.forEach(t => {
      if (t.transactionType === 'DR') totalDebit += Number(t.transactionAmount);
      else if (t.transactionType === 'CR') totalCredit += Number(t.transactionAmount);
    });

    const closingBalance = openingBalance + totalCredit - totalDebit + interestAmount;

    return {
      memberNumber: member.mbno,
      memberName: member.fullName,
      accountNumber: member.mbno,
      openingBalance,
      totalDebit,
      totalCredit,
      averageBalance,
      interestAmount,
      closingBalance,
      days: dayCount,
    };
  }

  /**
   * F3: FD Interest — exact legacy formula (Days/Months/Years)
   * Legacy: (P*R*Y)/100 + (P*R*M)/1200 + (P*R*D)/36500
   */
  private async calculateMemberFDInterest(
    member: MemberMaster,
    fromDate: Date,
    toDate: Date,
    annualRate: number,
    manager: any,
  ): Promise<InterestCalculationResultDto> {
    const fdAccounts = await manager.query(
      `SELECT account_number, fdamount, rate, depdate, matdate,
              COALESCE(interestbalance, 0) as interestbalance,
              COALESCE(intpaid, 0) as intpaid
       FROM fdmaster
       WHERE mbno = $1 AND fdrdflag = 'F'
         AND (status = '0' OR status = 'A' OR status IS NULL)`,
      [member.mbno]
    );

    let totalInterest = 0;
    let totalPrincipal = 0;
    // BUG FIX 53: a member with more than one FD account previously had the
    // *combined* interestAmount applied to every one of their fdmaster rows when
    // posting (confirmed live: two real FD accounts with very different principals
    // and rates both ended up with the identical intpaid value after one post).
    // Tracking each account's own net interest here so the caller can update each
    // row with its own share instead of the aggregate.
    const perAccount: { accountNumber: string; netInterest: number }[] = [];

    for (const fd of fdAccounts) {
      const principal = parseFloat(fd.fdamount) || 0;
      const rate = parseFloat(fd.rate) || annualRate;
      const depositDate = new Date(fd.depdate);
      const calcDate = toDate < new Date(fd.matdate || toDate) ? toDate : new Date(fd.matdate);

      const interest = this.calculateFDInterest(principal, rate, depositDate, calcDate);
      const alreadyPaid = parseFloat(fd.intpaid) || 0;
      const netInterest = Math.round(Math.max(interest - alreadyPaid, 0) * 100) / 100;

      perAccount.push({ accountNumber: fd.account_number, netInterest });
      totalInterest += netInterest;
      totalPrincipal += principal;
    }

    totalInterest = Math.round(totalInterest * 100) / 100;

    return {
      memberNumber: member.mbno,
      memberName: member.fullName,
      accountNumber: fdAccounts[0]?.account_number || member.mbno,
      openingBalance: totalPrincipal,
      totalDebit: 0,
      totalCredit: 0,
      averageBalance: totalPrincipal,
      interestAmount: totalInterest,
      closingBalance: totalPrincipal + totalInterest,
      days: Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)),
      fdAccountBreakdown: perAccount,
    } as InterestCalculationResultDto & { fdAccountBreakdown: typeof perAccount };
  }

  /**
   * FD interest exact formula matching legacy stored procedure
   */
  private calculateFDInterest(principal: number, annualRate: number, depositDate: Date, calcDate: Date): number {
    let totalDays = Math.ceil((calcDate.getTime() - depositDate.getTime()) / (1000 * 60 * 60 * 24));
    if (totalDays <= 0) return 0;

    const years = Math.floor(totalDays / 365);
    let remaining = totalDays - (years * 365);
    const months = Math.floor(remaining / 30);
    const days = remaining - (months * 30);

    const yearInterest = (principal * annualRate * years) / 100;
    const monthInterest = (principal * annualRate * months) / 1200;
    const dayInterest = (principal * annualRate * days) / 36500;

    return Math.round((yearInterest + monthInterest + dayInterest) * 100) / 100;
  }

  /**
   * F4: RD Interest — product-based calculation matching legacy Pr_RDInterestCalculation
   * Builds running balance from ledger, calculates balance×days products
   */
  private async calculateMemberRDInterest(
    member: MemberMaster,
    fromDate: Date,
    toDate: Date,
    annualRate: number,
    manager: any,
  ): Promise<InterestCalculationResultDto> {
    // BUG FIX 53: this filtered `headtype = 'RD' OR headtype LIKE 'RD%'` — headmaster
    // has no 'RD'-prefixed headtype at all (confirmed live; the real 9 headtypes are
    // ALN, BANK, CD, CINH, MD, MD1, OTH, RLN, SHR), so this always returned zero rows
    // and RD interest was silently ₹0 for every run. RD principal recovery is posted
    // under headtype 'CD' / code L1004 (same head as CD — confirmed this session in
    // ledger-posting.service.ts's bulk recovery, which posts rd_amount to L1004), so
    // that's the real code RD ledger transactions actually carry.
    const rdHeads = await manager.query(
      `SELECT code FROM headmaster WHERE headtype = 'CD'`
    );
    const rdCodes = rdHeads.map((h: any) => h.code.trim());

    if (rdCodes.length === 0) {
      return {
        memberNumber: member.mbno, memberName: member.fullName, accountNumber: member.mbno,
        openingBalance: 0, totalDebit: 0, totalCredit: 0, averageBalance: 0,
        interestAmount: 0, closingBalance: 0, days: 0,
      };
    }

    // Opening balance: all RD transactions before fromDate
    const opResult = await manager.query(`
      SELECT COALESCE(SUM(CASE WHEN trans_type='CR' THEN trans_amt::numeric ELSE -trans_amt::numeric END), 0) as bal
      FROM ledger WHERE mbno = $1 AND code = ANY($2) AND trans_date::date < $3::date
    `, [member.mbno, rdCodes, fromDate]);
    const openingBalance = parseFloat(opResult[0]?.bal) || 0;

    // Period transactions sorted by date
    const txns = await manager.query(`
      SELECT trans_date, trans_type, trans_amt::numeric as amt
      FROM ledger WHERE mbno = $1 AND code = ANY($2)
        AND trans_date::date >= $3::date AND trans_date::date <= $4::date
      ORDER BY trans_date, ledgerid
    `, [member.mbno, rdCodes, fromDate, toDate]);

    // Build product-based interest: sum of (balance × days at that balance level)
    let runningBalance = openingBalance;
    let totalProduct = 0;
    let lastDate = new Date(fromDate);
    let totalDebit = 0;
    let totalCredit = 0;

    for (const txn of txns) {
      const txnDate = new Date(txn.trans_date);
      const daysBetween = Math.max(Math.ceil((txnDate.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24)), 0);
      totalProduct += runningBalance * daysBetween;

      const amt = parseFloat(txn.amt) || 0;
      if (txn.trans_type === 'CR') {
        runningBalance += amt;
        totalCredit += amt;
      } else {
        runningBalance -= amt;
        totalDebit += amt;
      }
      lastDate = txnDate;
    }

    // Remaining days after last transaction
    const remainingDays = Math.max(Math.ceil((toDate.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24)), 0);
    totalProduct += runningBalance * remainingDays;

    const totalDays = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24));
    const interestAmount = Math.round((totalProduct * annualRate / 36500) * 100) / 100;
    const averageBalance = totalDays > 0 ? totalProduct / totalDays : 0;

    return {
      memberNumber: member.mbno,
      memberName: member.fullName,
      accountNumber: member.mbno,
      openingBalance,
      totalDebit,
      totalCredit,
      averageBalance,
      interestAmount,
      closingBalance: runningBalance + interestAmount,
      days: totalDays,
    };
  }

  /**
   * Calculate daily balances for the period
   */
  private calculateDailyBalances(transactions: Ledger[], fromDate: Date, toDate: Date, startBalance: number) {
    const dailyBalances = [];
    let currentBalance = startBalance;

    const currentDate = new Date(fromDate);
    let transactionIndex = 0;

    while (currentDate <= toDate) {
      // Process all transactions for this date
      while (transactionIndex < transactions.length) {
        const transaction = transactions[transactionIndex];
        const transDate = new Date(transaction.transactionDate);

        // Compare dates without time
        if (transDate.toLocaleDateString() === currentDate.toLocaleDateString()) {
          const amount = Number(transaction.transactionAmount);
          if (transaction.transactionType === 'CR') {
            currentBalance += amount;
          } else if (transaction.transactionType === 'DR') {
            currentBalance -= amount;
          }
          transactionIndex++;
        } else if (transDate > currentDate) {
          break;
        } else {
          // Transaction date is before current date (shouldn't happen with sorted query but good to handle)
          transactionIndex++;
        }
      }

      dailyBalances.push({
        date: new Date(currentDate),
        balance: currentBalance,
      });

      currentDate.setDate(currentDate.getDate() + 1);
    }

    return dailyBalances;
  }

  /**
   * Create ledger entry for interest credit
   */
  private async createInterestLedgerEntry(
    member: MemberMaster,
    calculation: InterestCalculationResultDto,
    voucherNumber: string,
    narration: string,
    manager: any,
    accountHead: string,
    accountType: string = 'SB',
    expenseHeadCode?: string,
    /** ES-457: the period's last day - the legacy dates its interest journals at the period end, not at the run time */
    postingDate: Date = new Date(),
  ) {
    const transactionNumber = await this.generateTransactionNumber(manager);
    // BUG FIX 53: ledgerid is required (see entity fix) — generate it the same way
    // as trans_no, under the same lock scope.
    const ledgerId = await this.getNextId(manager, 'ledger', 'ledgerid');

    // CR member's account — interest credited increases the member's balance.
    // BUG FIX 53: accountType was hardcoded 'SB' here regardless of what was actually
    // being processed — an RD or FD interest run silently wrote its ledger legs as if
    // they were SB transactions.
    await manager.save(Ledger, {
      transactionNumber,
      ledgerId,
      transactionDate: postingDate,
      transactionType: 'CR',
      code: accountHead,
      memberNumber: member.mbno,
      accountNumber: calculation.accountNumber,
      accountType,
      transactionAmount: calculation.interestAmount,
      receiptVoucherNumber: voucherNumber,
      voucherType: 'IN',
      modeOfPayment: 'T',
      balance: calculation.closingBalance,
      narration,
      username: 'SYSTEM',
    });

    // DR Interest Expense head — balancing debit records the cost to the society.
    // BUG FIX 53: this used to look up busrules.sbinthead/rdinthead/fdinthead —
    // confirmed live that none of these columns exist in busrules at all (dumped
    // all 59 real columns), so this was a hard SQL error ("column does not exist"),
    // not just a bad fallback — every posting attempt would crash here. There's also
    // no real "interest expense on savings" head anywhere in headmaster to point at
    // instead (checked; the only close name match, E1027, is for security deposits,
    // unrelated) — same class of genuinely-missing-GL-head gap as SB's A001/FD's
    // liability head elsewhere this session. Made it caller-configurable via the DTO
    // instead of querying a nonexistent column, so a real code can be supplied once
    // decided without another code change; L1028 kept only as an already-flagged
    // (confirmed wrong: "G.S.L.I PAYABLE") placeholder default.
    const debitTransNo = await this.generateTransactionNumber(manager);
    const debitLedgerId = await this.getNextId(manager, 'ledger', 'ledgerid');
    const intExpenseCode = expenseHeadCode || 'L1028';
    await manager.save(Ledger, {
      transactionNumber: debitTransNo,
      ledgerId: debitLedgerId,
      transactionDate: postingDate,
      transactionType: 'DR',
      code: intExpenseCode,
      // ES-457: a head-only leg, as the legacy interest journals (E1026: member 0, type OTH) and this app's other
      // postings (income and cash legs) have it. Tagged with the member's number and type SB it was counted in the
      // member's savings balance, so the credited interest was netted away again by every later period and report.
      memberNumber: 0,
      accountNumber: 0,
      accountType: 'OTH',
      transactionAmount: calculation.interestAmount,
      receiptVoucherNumber: voucherNumber,
      voucherType: 'IN',
      modeOfPayment: 'T',
      balance: 0,
      narration: `Interest expense - ${narration}`,
      username: 'SYSTEM',
    });
  }

  /**
   * ES-457: the code of the head the interest on savings is debited to, created in the head master when it is not
   * there yet (expense head under E1000, next free E code). Found by name, so a re-load of the head master from the
   * legacy cannot leave the posting pointing at a code that now means something else. Runs inside the posting
   * transaction under its own advisory lock, so two runs cannot both create it.
   */
  private async ensureSavingsInterestExpenseHead(manager: any): Promise<string> {
    const found = await manager.query(`SELECT code FROM headmaster WHERE head_name = $1 LIMIT 1`, [SB_INTEREST_EXPENSE_HEAD_NAME]);
    if (found.length > 0) return String(found[0].code);
    await manager.query(`SELECT pg_advisory_xact_lock(hashtext('headmaster_new_code'))`);
    const again = await manager.query(`SELECT code FROM headmaster WHERE head_name = $1 LIMIT 1`, [SB_INTEREST_EXPENSE_HEAD_NAME]);
    if (again.length > 0) return String(again[0].code);
    const next = await manager.query(
      `SELECT COALESCE(MAX(SUBSTRING(code FROM 2)::int), 1000) + 1 AS n FROM headmaster WHERE pflag = 'E' AND code ~ '^E[0-9]+$'`,
    );
    const code = `E${next[0].n}`;
    await manager.query(
      `INSERT INTO headmaster (code, parent_code, hposition, head_name, interest, headtype, op_bal, pflag)
       VALUES ($1, 'E1000', '', $2, 'N', 'OTH', 0, 'E')`,
      [code, SB_INTEREST_EXPENSE_HEAD_NAME],
    );
    this.logger.log(`Created expense head ${code} ${SB_INTEREST_EXPENSE_HEAD_NAME}`);
    return code;
  }

  // BUG FIX 53: replaces both generateVoucherNumber() and generateTransactionNumber()
  // below, and is also used to generate interestmaster.id, interestpaid.rowid, and
  // ledger.ledgerid — none of which have a real DB sequence/default (confirmed via
  // information_schema). Same transaction-scoped advisory-lock MAX()+1 pattern used
  // throughout the rest of this codebase (e.g. compulsory-deposit.service.ts's
  // getNextId) to serialize concurrent callers without needing new sequence objects.
  // ES-497: a run (one transaction = one queryRunner.manager) used to repeat the same advisory lock queries for every
  // member (two getNextId calls per posted leg). A transaction-level advisory lock is held until commit, so after the
  // first call on a transaction manager the later calls skip it. Only managers that belong to a transaction are
  // remembered; a manager outside a transaction keeps taking the lock on every call (it would be released at once).
  private readonly lockedKeysByManager = new WeakMap<object, Set<string>>();

  private async getNextId(manager: any, table: string, col: string): Promise<number> {
    const inTransaction = !!manager?.queryRunner?.isTransactionActive;
    let held = inTransaction ? this.lockedKeysByManager.get(manager) : undefined;
    if (inTransaction && !held) { held = new Set<string>(); this.lockedKeysByManager.set(manager, held); }
    const key = `${table}.${col}`;
    if (!held?.has(key)) {
      await lockNextId(manager, table, col); // the shared helper: same keys and same lock order as every other posting (ES-445)
      held?.add(key);
    }
    const res = await manager.query(`SELECT COALESCE(MAX(${col}), 0) + 1 as next_id FROM ${table}`);
    return parseInt(res[0].next_id);
  }

  /**
   * Generate unique transaction number for the ledger.
   * BUG FIX 53: this used to run `SELECT MAX(trans_no::BIGINT)... FOR UPDATE` — Postgres
   * rejects FOR UPDATE combined with an aggregate function outright (confirmed live:
   * every call threw). Also used this.ledgerRepository outside the active transaction,
   * letting concurrent runs see the same MAX. Now uses the shared advisory-lock pattern.
   */
  private async generateTransactionNumber(manager?: any): Promise<string> {
    const mgr = manager || this.dataSource.manager;
    const next = await this.getNextId(mgr, 'ledger', 'trans_no');
    return String(next);
  }

  /**
   * Get interest calculation history
   */
  async getInterestHistory(): Promise<InterestHistoryDto[]> {
    const history = await this.interestMasterRepository
      .createQueryBuilder('im')
      .leftJoin('im.interestPaidRecords', 'ip')
      .select([
        'im.id',
        'im.intType',
        'im.fromDate',
        'im.toDate',
        'im.rate',
        'COUNT(ip.mbno) as memberCount',
        'SUM(ip.interest) as totalAmount',
      ])
      .groupBy('im.id, im.intType, im.fromDate, im.toDate, im.rate')
      .getRawMany();

    // ES-984: the raw aliases carry the DB column names (im_frdt / im_todt / im_inttype), not the entity property names, so
    // the period and type used to come back undefined and the window showed today's date for every batch.
    const pick = (item: any, ...keys: string[]) => {
      for (const k of keys) if (item[k] !== undefined && item[k] !== null) return item[k];
      return undefined;
    };
    const dateText = (v: any) => {
      if (v === undefined || v === null) return undefined;
      return v instanceof Date ? formatDateForDB(v) : String(v).slice(0, 10);
    };
    const rows = history.map(item => ({
      id: pick(item, 'im_id'),
      intType: pick(item, 'im_inttype', 'im_intType'),
      fromDate: dateText(pick(item, 'im_frdt', 'im_fromDate')),
      toDate: dateText(pick(item, 'im_todt', 'im_toDate')),
      rate: parseFloat(pick(item, 'im_rate', 'im_intrate')),
      totalAmount: parseFloat(item.totalAmount ?? item.totalamount) || 0,
      memberCount: parseInt(item.memberCount ?? item.membercount) || 0,
    }));
    // newest period first
    rows.sort((a, b) => String(b.fromDate ?? '').localeCompare(String(a.fromDate ?? '')) || Number(b.id) - Number(a.id));
    return rows as any;
  }

  /**
   * Get current interest rate for savings accounts
   */
  async getCurrentInterestRate(): Promise<number> {
    const currentRate = await this.interestMasterRepository.findOne({
      where: {
        intType: 'SB',
      },
      order: {
        id: 'DESC',
      },
    });

    return currentRate ? currentRate.rate : 4.0; // Default 4% if no rate found
  }

  /**
   * Get interest calculation preview without saving
   */
  async previewInterestCalculation(dto: UpdateSavingInterestDto): Promise<InterestRunSummaryDto> {
    const fromDate = new Date(dto.fromDate);
    const toDate = new Date(dto.toDate);

    if (fromDate >= toDate) {
      throw new BadRequestException('From date must be before to date');
    }

    const accountTypeCode = dto.accountType || 'SB';
    assertNotRdCd(accountTypeCode);
    assertSbTypeEnabled(accountTypeCode);
    const allMembers = await this.getEligibleMembers();
    let eligibleMembers = dto.memberNo
      ? allMembers.filter(m => m.mbno === dto.memberNo)
      : allMembers;
    // ES-510: a member with no ledger row of this account type up to the period end has no balance and no movement,
    // so the calculation can only give 0 interest and the member is left out of the result anyway. Before, the daily
    // calculation ran for every active member (two queries each) even when only a few held the account. FD and RD
    // read their own tables, so they keep the full list.
    if (accountTypeCode !== 'FD' && accountTypeCode !== 'RD' && eligibleMembers.length > 0) {
      const holders: Array<{ mbno: string }> = await this.dataSource.query(
        `SELECT DISTINCT mbno FROM ledger WHERE acc_type = $1 AND trans_date <= $2`,
        [accountTypeCode, toDate],
      );
      const holderSet = new Set(holders.map(h => String(h.mbno)));
      eligibleMembers = eligibleMembers.filter(m => holderSet.has(String(m.mbno)));
    }
    const memberCalculations: InterestCalculationResultDto[] = [];
    // ES-754: a member whose calculation fails used to vanish from the preview (the error went only to the log), so the
    // preview total looked complete while the real run, which stops on the first failure, would fail. They are listed now.
    const failedMembers: Array<{ memberNumber: string; memberName: string; error: string }> = [];
    let totalInterestAmount = 0;

    // Calculate interest for each member
    for (const member of eligibleMembers) {
      try {
        const calculation = await this.calculateMemberInterest(
          member,
          fromDate,
          toDate,
          dto.interestRate,
          this.dataSource.manager,
          accountTypeCode,
        );

        if (calculation.interestAmount > 0) {
          memberCalculations.push(calculation);
          totalInterestAmount += calculation.interestAmount;
        }
      } catch (error) {
        this.logger.error(`Error in preview calculation for member ${member.mbno}:`, error);
        failedMembers.push({
          memberNumber: String(member.mbno),
          memberName: String((member as any).fullName ?? (member as any).full_name ?? ''),
          error: String((error as any)?.message ?? error).slice(0, 200),
        });
      }
    }

    return {
      totalMembers: memberCalculations.length,
      totalInterestAmount,
      fromDate: dto.fromDate,
      toDate: dto.toDate,
      interestRate: dto.interestRate,
      voucherNumber: dto.voucherNumber || 'PREVIEW',
      calculationDate: new Date().toISOString(),
      memberCalculations,
      ...(failedMembers.length > 0 ? { failedMembers } : {}),
    };
  }

  /**
   * Validate interest calculation parameters
   */
  async validateInterestParameters(dto: UpdateSavingInterestDto): Promise<{
    valid: boolean;
    message: string;
    eligibleMembers?: number;
  }> {
    try {
      const problem = interestParameterProblem(dto);
      if (problem) return { valid: false, message: problem };
      // ES-954: same account-type rules as the real run (an unknown type used to be "valid", a disabled SB too)
      const typeCode = String(dto.accountType || 'SB').trim().toUpperCase();
      try {
        assertNotRdCd(typeCode);
        if (!INTEREST_ACCOUNT_TYPES.includes(typeCode)) {
          return { valid: false, message: `Unknown account type '${dto.accountType}'. Use ${INTEREST_ACCOUNT_TYPES.join(' or ')}.` };
        }
        assertSbTypeEnabled(typeCode);
      } catch (e: any) {
        return { valid: false, message: e?.message || 'Account type is not allowed' };
      }
      const fromDate = new Date(dto.fromDate);
      const toDate = new Date(dto.toDate);

      // ES-984: a period that has not happened yet is not valid (same rule as the real run, ES-865)
      const workingDay = (await resolvePostingDate(this.dataSource.manager, 'INTEREST_CALC_POST')).date;
      if (String(dto.toDate).slice(0, 10) > workingDay) {
        return { valid: false, message: `The period end ${String(dto.toDate).slice(0, 10)} is after the working date ${workingDay}. Interest can only be posted up to the working date.` };
      }

      // Check for existing calculation
      const existingRun = await this.findOverlappingRun(this.dataSource.manager, typeCode, fromDate, toDate, dto.memberNo);

      if (existingRun) {
        return { valid: false, message: 'Interest has already been calculated for this period' };
      }

      // Get eligible members count
      const eligibleMembers = await this.getEligibleMembers();

      return {
        valid: true,
        message: 'Parameters are valid',
        eligibleMembers: eligibleMembers.length,
      };

    } catch (error) {
      return { valid: false, message: 'Validation failed: ' + error.message };
    }
  }

  /**
   * Yearly Fund Process (year end). The legacy posted, once a year per member: DR E1026 / CR L1004 (interest on compulsory
   * deposit), DR L1024 / CR L1004 (dividend) and DR L1004 / CR L1003 (group insurance). This window used to credit CASH IN
   * HAND (A1001) with an interest worked out from the monthly-deposit fields and to post the insurance to a placeholder head
   * (L4001); both are gone (ES-583). Now:
   *   - the RD/CD interest is worked out and posted by the RD/CD engine (RD/CD Financial Year Closing) for every member, the
   *     legacy way (DR E1026 / CR L1004 per member, dated the year end);
   *   - the group insurance is deducted by the Group Insurance window (one run per year, DR L1004 / CR L1003), not here;
   *   - the dividend is worked out only by the Dividend Calculation window (ES-599); this window just reports whether it
   *     has been calculated for the year.
   */
  /** ES-1301: the yearly fund posting that is running, or the last one since the server started. */
  private yearlyRun: YearlyFundRun | null = null;

  /**
   * ES-1301: starts the yearly fund posting in the background and answers at once; the window asks for the progress. A refusal
   * (year not ended, no such year, no financial year engine) comes within the first moments, so it is waited for and given back as the
   * answer. A second start while one is running is refused, never run next to it.
   */
  async startYearlyFund(dto: UpdateSavingInterestDto, username: string, waitMs = 1500): Promise<YearlyFundStatus> {
    const done = this.runYearlyFund(dto, username);
    done.catch(() => undefined); // the failure is kept in the run; without this it would be an unhandled rejection
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, waitMs))]);
    return this.yearlyFundStatus();
  }

  /** The posting itself, one at a time; the old call that waits for the whole run comes through here as well. */
  async runYearlyFund(dto: UpdateSavingInterestDto, username: string): Promise<InterestRunSummaryDto> {
    if (this.yearlyRun?.state === 'running') {
      throw new ConflictException(`The yearly fund posting is already running (started by ${this.yearlyRun.by}). Wait until it has finished.`);
    }
    const run: YearlyFundRun = { state: 'running', by: username, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null };
    this.yearlyRun = run;
    try {
      const res = await this.processYearlyFundProcess(dto, false, username);
      const { memberCalculations: _members, ...totals } = res; // the thousands of member rows are not needed for the answer
      run.result = totals;
      run.state = 'done';
      return res;
    } catch (e: any) {
      run.state = 'failed';
      run.error = e?.message || 'The posting stopped because of an error.';
      this.logger.error(`Yearly fund posting stopped: ${run.error}`, e?.stack);
      throw e;
    } finally {
      run.finishedAt = new Date().toISOString();
    }
  }

  yearlyFundStatus(): YearlyFundStatus {
    if (!this.yearlyRun) return { state: 'idle' };
    const p = this.rdClosing?.getClosingProgress?.();
    return { ...this.yearlyRun, members: p ? { total: p.total, done: p.done, failed: p.failed } : null };
  }

  async processYearlyFundProcess(dto: UpdateSavingInterestDto, isPreview: boolean = false, username: string = 'SYSTEM'): Promise<InterestRunSummaryDto> {
    if (!this.rdClosing) throw new BadRequestException('The RD/CD year-end engine is not available.');
    const toDate = new Date(dto.toDate);
    if (Number.isNaN(toDate.getTime())) throw new BadRequestException('A valid financial year end date is needed.');
    const toYmd = `${toDate.getFullYear()}-${String(toDate.getMonth() + 1).padStart(2, '0')}-${String(toDate.getDate()).padStart(2, '0')}`;
    const fy = await this.dataSource.query(
      `SELECT yearcode, to_char((start_date + interval '12 hours')::date, 'YYYY-MM-DD') AS s FROM yearend WHERE $1::date BETWEEN (start_date + interval '12 hours')::date AND (end_date + interval '12 hours')::date LIMIT 1`,
      [toYmd],
    );
    if (!fy?.[0]) throw new BadRequestException(`No financial year contains ${toYmd}.`);
    const yearcode = Number(fy[0].yearcode);
    const startYear = Number(String(fy[0].s).slice(0, 4)); // a dividend is stored under the year its financial year starts in
    const calculationDate = new Date().toISOString();

    // 1. the dividend (ES-599): this window no longer declares it. The Dividend Calculation window is the one place
    // that works it out (Total Product x rate / 1200, stored under the year the financial year STARTS), so there is
    // one formula and one year convention, and the year-end run can never stop because dividend rows already exist.
    // It only says whether the year's dividend has been calculated yet.
    let dividendNote = '';
    if (!isPreview) {
      const rules = await this.systemConfigService.getBusinessRules();
      if (Number(rules['RULE_DIVIDEND_PCT'] || 0) > 0) {
        const calculated = await this.dataSource.query(`SELECT 1 FROM dividend_master WHERE year = $1 LIMIT 1`, [startYear]);
        dividendNote = calculated.length > 0
          ? `Dividend ${startYear}-${String((startYear + 1) % 100).padStart(2, '0')} already calculated`
          : `Dividend ${startYear}-${String((startYear + 1) % 100).padStart(2, '0')} NOT calculated yet: use Dividend Calculation`;
      }
    }

    // 2. the RD/CD interest, by the RD/CD engine
    let nameRows: any[] = [];
    try { nameRows = await this.dataSource.query(`SELECT mbno::bigint::text AS m, COALESCE(full_name, '') AS n FROM member_master`); } catch { nameRows = []; }
    const names = new Map<string, string>(nameRows.map((r: any) => [r.m, r.n]));
    const memberCalculations: InterestCalculationResultDto[] = [];
    let total = 0;
    let voucherNumber = isPreview ? 'PREVIEW' : 'PER MEMBER';
    let failedNote = '';
    let insuranceNote = '';
    let periodNote = '';
    if (isPreview) {
      // ES-1040: say so when the preview is of a year that is already closed (the figures are then a what-if, not what was credited)
      // or has not started yet on the Day-End working date
      try {
        const [closedRow] = await this.dataSource.query(
          `SELECT COUNT(*)::int AS n FROM rd_financial_year_summary WHERE yearcode = $1 AND closed_at IS NOT NULL`, [yearcode]);
        if (Number(closedRow?.n) > 0) periodNote = `NOTE: this financial year is already closed for ${closedRow.n} members; the figures are a what-if, not what was credited`;
        const work = (await getWorkingDateText(this.dataSource).catch(() => null)) || systemDateText();
        const [st] = await this.dataSource.query(`SELECT to_char((start_date + interval '12 hours')::date, 'YYYY-MM-DD') AS s FROM yearend WHERE yearcode = $1`, [yearcode]);
        if (st?.s && String(st.s) > String(work)) periodNote = [periodNote, `NOTE: this financial year starts on ${st.s}, after the working date ${work}; nothing is due yet`].filter(Boolean).join(' - ');
      } catch { /* the note is only a help */ }
      const PAGE = 1000; // ES-1040: every page repeats the shared reads, so few large pages are quicker than many small ones
      for (let offset = 0; ; offset += PAGE) {
        const page = await this.rdClosing.previewFinancialYearClosing(yearcode, PAGE, offset);
        for (const p of page.members) {
          const interest = Number(p.totalInterestIfClosedNow || 0);
          memberCalculations.push({
            memberNumber: p.mbno, memberName: names.get(p.mbno) ?? '', accountNumber: p.mbno, openingBalance: Number(p.currentBalance || 0),
            totalDebit: 0, totalCredit: interest, averageBalance: 0, interestAmount: interest, closingBalance: Number(p.currentBalance || 0) + interest, days: 365,
          });
          total += interest;
        }
        if (offset + PAGE >= page.total) break;
      }
    } else {
      // refused here while the year is still running (YEAR_NOT_ENDED), before any member is touched
      const res = await this.rdClosing.closeFinancialYear(yearcode, username);
      for (const r of res.succeeded) {
        const interest = Number(r.totalInterestCredited || 0);
        memberCalculations.push({
          memberNumber: r.mbno, memberName: names.get(r.mbno) ?? '', accountNumber: r.mbno, openingBalance: Number(r.openingBalance || 0),
          totalDebit: 0, totalCredit: interest, averageBalance: 0, interestAmount: interest, closingBalance: Number(r.closingBalance || 0), days: 365,
        });
        total += interest;
      }
      if (res.failed.length > 0) {
        failedNote = `${res.failed.length} member(s) could not be closed (already closed or an error): ${res.failed.slice(0, 5).map((f) => `${f.mbno}: ${f.error}`).join('; ')}`;
        this.logger.warn(`Yearly Fund Process: ${failedNote}`);
      }
    }

    // 3. the group insurance (optional): the Group Insurance run of the year (DR L1004 / CR L1003 per member), after the interest
    const lumpSum = Number(dto.insuranceLumpSum || 0);
    if (lumpSum > 0) {
      if (!this.groupInsurance) throw new BadRequestException('Group insurance is not available.');
      try {
        if (isPreview) {
          const gi = await this.groupInsurance.preview({ yearcode, lumpSum, limit: 1 });
          insuranceNote = `Group insurance: ${gi.summary.membersCharged} members, ${gi.summary.totalToCollect} to collect${gi.alreadyPosted ? ' (ALREADY POSTED for this year)' : ''}`;
        } else {
          const gi = await this.groupInsurance.post({ yearcode, lumpSum }, username);
          insuranceNote = `Group insurance posted: ${gi.membersCharged} members, ${gi.totalCharged}, voucher ${gi.voucherNo}`;
        }
      } catch (e: any) {
        insuranceNote = `Group insurance NOT posted: ${e?.message || e}`;
        this.logger.warn(`Yearly Fund Process: ${insuranceNote}`);
      }
    }

    return {
      totalMembers: memberCalculations.length,
      totalInterestAmount: Math.round(total * 100) / 100,
      fromDate: dto.fromDate,
      toDate: dto.toDate,
      interestRate: 0,
      voucherNumber: [voucherNumber, periodNote, failedNote, insuranceNote, dividendNote].filter(Boolean).join(' - '),
      calculationDate,
      memberCalculations,
    };
  }
}
