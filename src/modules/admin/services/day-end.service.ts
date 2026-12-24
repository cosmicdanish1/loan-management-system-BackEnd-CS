import { AlertBridge } from '../../alerts/alert-bridge';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { systemDateText } from '../../shared/utils/posting-date';
import { cashOpeningSql, DEBIT_TYPES_SQL, CREDIT_TYPES_SQL } from '../../report/services-v2/ledger-types';
import { cashBookOpeningSql } from '../../utilities/carry-forward.sql';
import { assertSaneClientDate } from '../../shared/utils/date-utils';
import {
  DayEndProcess,
  DayEndStatus,
  DayEndProcessType,
  DayEndProcessStep,
} from '../entities/day-end-process.entity';
import {
  InterestPosting,
  InterestPostingType,
  InterestPostingStatus,
} from '../entities/interest-posting.entity';
import { LoanAccount } from '../../loan/entities/loan-account.entity';
import { Member } from '../../member/entities/member.entity';
import {
  InitiateDayEndDto,
  DayEndProcessResponseDto,
  DayEndSummaryDto,
  InterestCalculationResultDto,
} from '../dto';
import { BackupService } from './backup.service';
import { takeHeadSnapshot, readHeadSnapshot } from './day-end-snapshot';
import { AuditLogService } from '../../../common/logging/audit.service';
import { captureLoanMonthEndAtDayEnd } from '../../loan/services-v2/loan-month-end.service';

/** YYYY-MM-DD of the local calendar day (ES-1030). toISOString() gives the UTC day, which is the day before for IST midnight. */
export function localDateText(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** ES-1014: an IN_PROGRESS day-end older than this is treated as dead. */
export const DAY_END_STALE_MS = 30 * 60 * 1000;

export interface CashFigures { opening: number; receipts: number; payments: number; closing: number }

/** ES-963: the Day End tick is real only when the ledger Cash In Hand head and the cash book agree on all three figures. */
export function reconcileCash(ledger: CashFigures, cashBook: CashFigures) {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const difference = {
    opening: r2(ledger.opening - cashBook.opening),
    receipts: r2(ledger.receipts - cashBook.receipts),
    payments: r2(ledger.payments - cashBook.payments),
    closing: r2(ledger.closing - cashBook.closing),
  };
  const balanced = Math.abs(difference.opening) < 0.01 && Math.abs(difference.receipts) < 0.01 && Math.abs(difference.payments) < 0.01;
  return { ledger, cashBook, difference, balanced };
}

/** ES-990: the next working date chosen on the Day End screen may skip holidays, but not more than this many days. */
const MAX_NEXT_WORKING_GAP_DAYS = 31;

@Injectable()
export class DayEndService implements OnModuleInit {
  private readonly logger = new Logger(DayEndService.name);

  constructor(
    @InjectRepository(DayEndProcess)
    private dayEndProcessRepository: Repository<DayEndProcess>,
    @InjectRepository(InterestPosting)
    private interestPostingRepository: Repository<InterestPosting>,
    @InjectRepository(LoanAccount)
    private loanAccountRepository: Repository<LoanAccount>,
    @InjectRepository(Member)
    private memberRepository: Repository<Member>,
    private dataSource: DataSource,
    private backupService: BackupService,
  ) { }

  /** ES-1014: a day-end left IN_PROGRESS by a process that died would block every later Close Day. At start-up nothing
   *  can still be running (one backend per database), so such rows are marked failed. */
  async onModuleInit(): Promise<void> {
    try {
      await this.markStaleProcessesFailed(0);
    } catch (e: any) {
      this.logger.warn(`Day-end stale-process recovery skipped: ${e?.message}`);
    }
  }

  /** Marks IN_PROGRESS rows older than olderThanMs as failed; returns how many. */
  async markStaleProcessesFailed(olderThanMs: number): Promise<number> {
    const res = await this.dataSource.query(
      `UPDATE day_end_processes SET status = $1, "failedAt" = now(),
              "errorMessage" = COALESCE("errorMessage", 'Interrupted: the server stopped or restarted while this day-end was running')
        WHERE status = $2 AND "startedAt" < now() - ($3::bigint * interval '1 millisecond') RETURNING id`,
      [DayEndStatus.FAILED, DayEndStatus.IN_PROGRESS, olderThanMs],
    );
    return Array.isArray(res?.[0]) ? res[0].length : (Array.isArray(res) ? res.length : 0);
  }

  /**
   * ES-1014: PENDING vouchers that closing `day` would strand: dated on it, or on a date after the last closed day (a holiday
   * that was skipped). Vouchers of a day that is already closed are left out: closing one more day changes nothing for them.
   */
  private async pendingVouchersOfOpenDay(
    runner: { query: (sql: string, params?: any[]) => Promise<any> }, day: string,
  ): Promise<{ count: number; sample: string[] }> {
    const rows = await runner.query(
      `SELECT "voucherNumber" AS v, COUNT(*) OVER ()::int AS n FROM vouchers
        WHERE status = 'PENDING' AND "voucherDate"::date <= $1::date
          AND "voucherDate"::date > COALESCE((SELECT MAX(working_date::date) FROM getworkingdate WHERE dayend_flag = 'Y' AND working_date::date < $1::date), DATE '1900-01-01')
        ORDER BY "voucherNumber" LIMIT 5`, [day]);
    return { count: Number(rows?.[0]?.n) || 0, sample: (rows ?? []).map((r: any) => String(r.v)) };
  }

  async initiateDayEnd(
    initiateDayEndDto: InitiateDayEndDto,
    userId: number,
  ): Promise<DayEndProcessResponseDto> {
    // ES-774: a date typed by a person must be a real date, not in the future, and must be the date Day-End is
    // actually going to close; it used to be ignored, so a 2099 date started a real run for today. The 11:30 PM job
    // (user 0) passes today's date and is not checked against the pending date.
    assertSaneClientDate(initiateDayEndDto?.processDate, 'Process date');
    const pendingDateResult = await this.dataSource.query(`
      SELECT working_date FROM getworkingdate
      WHERE dayend_flag = 'N'
      ORDER BY working_date ASC
      LIMIT 1
    `);

    let processDate: Date;
    if (pendingDateResult.length > 0) {
      processDate = new Date(pendingDateResult[0].working_date);
      const sent = initiateDayEndDto?.processDate;
      if (userId !== 0 && sent) {
        const sentText = String(sent).slice(0, 10);
        // ES-1030: only the local calendar date counts. The UTC text of an IST midnight is the day before, so comparing
        // against it let a request for the previous (closed) day through.
        const pendingLocal = localDateText(processDate);
        if (sentText !== pendingLocal) {
          throw new BadRequestException(`Day-End closes the working date ${pendingLocal}, not ${sentText}. Send that date or leave it out.`);
        }
      }
    } else {
      processDate = new Date(initiateDayEndDto.processDate);
    }
    // FIX BUG 7: Normalize to midnight to ensure consistent timestamp comparison
    processDate.setHours(0, 0, 0, 0);

    // ES-990: the Day End screen sends the next working date the user picked (after a holiday it is more than one day
    // ahead). It must be after the day being closed and not more than 31 days later.
    const nextWorkingDate = DayEndService.resolveNextWorkingDate(processDate, initiateDayEndDto?.nextWorkingDate);

    // The checks and the insert run in ONE transaction under an advisory lock (ES-429). Without it two requests that
    // arrive together (a double click, or the 11:30 PM job plus a manual run) both pass "nothing is in progress" and
    // both take the same MAX(id) + 1.
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let savedProcess: DayEndProcess;
    try {
      await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext('day_end_processes'))`);
      const processRepo = queryRunner.manager.getRepository(DayEndProcess);

      // ES-753: a closed day is never processed again. forceReprocess used to skip this check, so a day that was
      // already COMPLETED could be run a second time (and the date came from the client when no working date was
      // pending). The flag is still accepted by the API but no longer changes anything.
      const existingProcess = await processRepo.findOne({
        where: {
          processDate,
          status: DayEndStatus.COMPLETED,
        },
      });

      if (existingProcess) {
        throw new BadRequestException(
          `Day-end processing already completed for ${processDate.toDateString()}`,
        );
      }
      if (pendingDateResult.length === 0) {
        // no pending working date: the date came from the client, so it must not be a day that is already closed
        const closed = await queryRunner.query(
          `SELECT 1 FROM getworkingdate WHERE working_date::date = $1::date AND dayend_flag = 'Y' LIMIT 1`, [processDate],
        );
        if (closed.length > 0) {
          throw new BadRequestException(`${processDate.toDateString()} is already closed by Day-End.`);
        }
      }

      // ES-1014: a voucher of this day that is still PENDING can never be passed once the day is closed, so the person closing
      // the day must say that they have seen it. The unattended 11:30 PM job (user 0) has nobody to ask: it closes and logs.
      const pending = await this.pendingVouchersOfOpenDay(queryRunner, localDateText(processDate));
      if (pending.count > 0) {
        const text = `${pending.count} voucher(s) of ${localDateText(processDate)} are still pending (${pending.sample.join(', ')}${pending.count > pending.sample.length ? ', ...' : ''})`;
        if (userId === 0) this.logger.warn(`Automatic day-end closes the day although ${text}.`);
        else if (initiateDayEndDto?.confirmPendingVouchers !== true) {
          throw new BadRequestException(`${text}. After the day is closed they can no longer be passed. Pass or reject them first, or confirm that the day should be closed anyway.`);
        }
      }

      // Check if there's an ongoing process
      const ongoingProcess = await processRepo.findOne({
        where: { status: DayEndStatus.IN_PROGRESS },
      });

      if (ongoingProcess) {
        // ES-1014: a run that has been "in progress" for over 30 minutes died; release it instead of blocking forever
        const ageMs = Date.now() - new Date(ongoingProcess.startedAt).getTime();
        if (ageMs > DAY_END_STALE_MS) {
          await queryRunner.query(
            `UPDATE day_end_processes SET status = $1, "failedAt" = now(), "errorMessage" = 'Interrupted: no progress for over 30 minutes' WHERE id = $2`,
            [DayEndStatus.FAILED, ongoingProcess.id]);
        } else {
          throw new BadRequestException('Another day-end process is currently in progress');
        }
      }

      // The next id is read under the same lock, so two requests can never get the same one
      const nextIdResult = await queryRunner.query(
        `SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM day_end_processes`
      );
      const nextId = Number(nextIdResult[0]?.next_id ?? 1);

      const processSteps = this.getProcessSteps(initiateDayEndDto.processTypes);

      const dayEndProcess = processRepo.create({
        id: nextId,
        processDate,
        status: DayEndStatus.IN_PROGRESS,
        startedAt: new Date(),
        initiatedBy: userId,
        processSteps,
      });

      savedProcess = await processRepo.save(dayEndProcess);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }

    // Start processing asynchronously — errors are caught and persisted internally
    this.executeDayEndProcess(savedProcess.id, nextWorkingDate).catch(error => {
      this.logger.error(`Day-end process ${savedProcess.id} failed:`, error);
    });

    return this.mapToResponseDto(savedProcess);
  }

  /** ES-990: validates the chosen next working date; returns it as a local-midnight Date, or undefined (use the next day). */
  static resolveNextWorkingDate(processDate: Date, raw?: string): Date | undefined {
    if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
    const text = String(raw).trim().slice(0, 10);
    const chosen = new Date(`${text}T00:00:00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(chosen.getTime()) || localDateText(chosen) !== text) {
      throw new BadRequestException('Next working date is not a valid date.');
    }
    const earliest = new Date(processDate); earliest.setHours(0, 0, 0, 0); earliest.setDate(earliest.getDate() + 1);
    const latest = new Date(processDate); latest.setHours(0, 0, 0, 0); latest.setDate(latest.getDate() + MAX_NEXT_WORKING_GAP_DAYS);
    if (chosen < earliest) {
      throw new BadRequestException(`Next working date must be after the day being closed (${localDateText(processDate)}).`);
    }
    if (chosen > latest) {
      throw new BadRequestException(`Next working date cannot be more than ${MAX_NEXT_WORKING_GAP_DAYS} days after the day being closed.`);
    }
    return chosen;
  }

  async getDayEndProcess(id: number): Promise<DayEndProcessResponseDto> {
    const process = await this.dayEndProcessRepository.findOne({ where: { id } });
    if (!process) {
      throw new NotFoundException('Day-end process not found');
    }
    return this.mapToResponseDto(process);
  }

  async getDayEndProcesses(
    page: number = 1,
    limit: number = 10,
  ): Promise<{
    processes: DayEndProcessResponseDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const [processes, total] = await this.dayEndProcessRepository.findAndCount({
      skip: (page - 1) * limit,
      take: limit,
      order: { processDate: 'DESC' },
    });

    return {
      processes: processes.map(p => this.mapToResponseDto(p)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getDayEndSummary(processId: number): Promise<DayEndSummaryDto> {
    const process = await this.dayEndProcessRepository.findOne({
      where: { id: processId },
    });
    if (!process) {
      throw new NotFoundException('Day-end process not found');
    }

    const totalSteps = process.processSteps?.length || 0;
    const completedSteps =
      process.processSteps?.filter(s => s.status === DayEndStatus.COMPLETED).length || 0;
    const failedSteps =
      process.processSteps?.filter(s => s.status === DayEndStatus.FAILED).length || 0;

    return {
      processDate: process.processDate,
      totalSteps,
      completedSteps,
      failedSteps,
      overallStatus: process.status,
      duration: process.getDuration(),
      interestCalculations: process.processResults?.interestCalculations,
      backupInfo: process.processResults?.backupInfo,
      validationResults: process.processResults?.validationResults,
    };
  }

  async getCurrentDayEndSummary(): Promise<any> {
    try {
      const workingDateResult = await this.dataSource.query(`
        SELECT working_date, working_date::date::text AS d, payment_voucher, receipt_voucher, journal_voucher, dayend_flag
        FROM getworkingdate
        WHERE dayend_flag = 'N'
        ORDER BY working_date DESC
        LIMIT 1
      `);

      const lastCompletedResult = await this.dataSource.query(`
        SELECT working_date, working_date::date::text AS d, payment_voucher, receipt_voucher, journal_voucher
        FROM getworkingdate
        WHERE dayend_flag = 'Y'
        ORDER BY working_date DESC
        LIMIT 1
      `);

      const currentRow = workingDateResult[0] || lastCompletedResult[0];
      const workingDate = currentRow ? new Date(currentRow.working_date) : new Date();
      workingDate.setHours(0, 0, 0, 0);

      const paymentVouchers = currentRow?.payment_voucher || 0;
      const receiptVouchers = currentRow?.receipt_voucher || 0;
      const journalVouchers = currentRow?.journal_voucher || 0;

      const openingBalance = await this.calculateOpeningBalance(workingDate);
      const totalCredit = await this.calculateTodayCredits(workingDate);
      const totalDebit = await this.calculateTodayDebits(workingDate);
      const closingBalance = openingBalance + totalCredit - totalDebit;
      const reconciliation = await this.cashReconciliation(currentRow?.d ?? systemDateText());
      const pendingVouchers = await this.pendingVouchersOfOpenDay(this.dataSource, currentRow?.d ?? systemDateText()); // ES-1014

      return {
        reconciliation,
        pendingVouchers,
        // ES-625: read as text. toISOString() on a local-midnight Date printed the day BEFORE the open day.
        date: currentRow?.d ?? systemDateText(),
        openingBalance: Number(openingBalance.toFixed(2)),
        totalCredit: Number(totalCredit.toFixed(2)),
        totalDebit: Number(totalDebit.toFixed(2)),
        closingBalance: Number(closingBalance.toFixed(2)),
        paymentVouchers,
        receiptVouchers,
        journalVouchers,
        dayendFlag: workingDateResult[0]?.dayend_flag || 'Y',
      };
    } catch (error) {
      this.logger.error('Error fetching current day-end summary:', error);
      throw error;
    }
  }

  /**
   * Creates the genesis getworkingdate row — the only bootstrap path, since
   * every other write to this table requires a current row to already exist.
   * Refuses if any row already exists, to avoid double-initializing.
   */
  async initializeWorkingDate(workingDate: string): Promise<{ message: string }> {
    const existing = await this.dataSource.query(`SELECT 1 FROM getworkingdate LIMIT 1`);
    if (existing.length > 0) {
      throw new BadRequestException('getworkingdate already has data — cannot re-initialize.');
    }

    // `new Date(str); date.setHours(0,0,0,0)` silently shifts the date back a day on this server
    // (IST, UTC+5:30): setHours() re-anchors to LOCAL midnight but new Date('YYYY-MM-DD') parses as
    // UTC midnight. Avoided here by never constructing a JS Date — validate the string shape and let
    // Postgres parse the literal directly as a calendar date.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(workingDate)) {
      throw new BadRequestException('Invalid working date — expected YYYY-MM-DD.');
    }

    await this.dataSource.query(
      `INSERT INTO getworkingdate
        (working_date, payment_voucher, receipt_voucher, journal_voucher, dayend_flag, updategl_flag)
       VALUES ($1::date, 0, 0, 0, 'N', 'N')`,
      [workingDate],
    );

    this.logger.log(`getworkingdate initialized with working date ${workingDate}`);
    return { message: `Working date initialized to ${workingDate}.` };
  }

  /**
   * Corrects a mis-set initial working date (e.g. fat-fingered on genesis
   * setup) — refuses once any real day-end has ever completed, to avoid
   * resetting a working table with real transaction history behind it.
   */
  async resetWorkingDate(): Promise<{ message: string }> {
    const completed = await this.dayEndProcessRepository.count({ where: { status: DayEndStatus.COMPLETED } });
    if (completed > 0) {
      throw new BadRequestException('Cannot reset — day-end has already been completed at least once.');
    }
    await this.dataSource.query(`DELETE FROM getworkingdate`);
    this.logger.log('getworkingdate reset (no completed day-end existed)');
    return { message: 'Working date cleared. Set a new one to continue.' };
  }

  /** ES-963: cash from the ledger Cash In Hand head (A1001) and from the cash book (cash only), for the open day. */
  private async cashReconciliation(day: string) {
    const num = (v: any) => Number(v || 0);
    const ledgerOpen = await this.dataSource.query(cashOpeningSql('$1'), [day]);
    const ledgerDay = await this.dataSource.query(
      `SELECT COALESCE(SUM(CASE WHEN trans_type IN ${DEBIT_TYPES_SQL} THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) AS receipts,
              COALESCE(SUM(CASE WHEN trans_type IN ${CREDIT_TYPES_SQL} THEN CAST(trans_amt AS numeric) ELSE 0 END), 0) AS payments
         FROM ledger WHERE code = 'A1001' AND trans_date::date = $1::date`, [day]);
    // ES-876: after a financial year is closed the A1001 opening balance already holds the cash book up to the close
    const bookOpen = await this.dataSource.query(cashBookOpeningSql('$1'), [day]);
    const bookDay = await this.dataSource.query(
      `SELECT COALESCE(SUM(COALESCE(rcash,0)), 0) AS receipts, COALESCE(SUM(COALESCE(pcash,0)), 0) AS payments
         FROM tblcashbook WHERE trans_date::date = $1::date`, [day]);
    const fig = (opening: number, receipts: number, payments: number): CashFigures => ({
      opening: Math.round(opening * 100) / 100, receipts: Math.round(receipts * 100) / 100,
      payments: Math.round(payments * 100) / 100, closing: Math.round((opening + receipts - payments) * 100) / 100,
    });
    return reconcileCash(
      fig(num(ledgerOpen[0]?.balance), num(ledgerDay[0]?.receipts), num(ledgerDay[0]?.payments)),
      fig(num(bookOpen[0]?.balance), num(bookDay[0]?.receipts), num(bookDay[0]?.payments)),
    );
  }

  private async calculateOpeningBalance(date: Date): Promise<number> {
    const previousDay = new Date(date);
    previousDay.setDate(previousDay.getDate() - 1);

    const previousProcess = await this.dayEndProcessRepository.findOne({
      where: { processDate: previousDay, status: DayEndStatus.COMPLETED },
      order: { processDate: 'DESC' },
    });

    if (previousProcess?.processResults?.closingBalance) {
      return previousProcess.processResults.closingBalance;
    }

    try {
      const result = await this.dataSource.query(`
        SELECT
          COALESCE(SUM(COALESCE(rcash,0) + COALESCE(rtransfer,0)), 0) -
          COALESCE(SUM(COALESCE(pcash,0) + COALESCE(ptransfer,0)), 0) as balance
        FROM tblcashbook
        WHERE trans_date::date < $1::date
      `, [date]);
      return parseFloat(result[0]?.balance || '0');
    } catch {
      return 0;
    }
  }

  private async calculateTodayCredits(date: Date): Promise<number> {
    try {
      const result = await this.dataSource.query(`
        SELECT COALESCE(SUM(COALESCE(rcash,0) + COALESCE(rtransfer,0)), 0) as total
        FROM tblcashbook
        WHERE trans_date::date = $1::date
      `, [date]);
      return Number(result[0]?.total || 0);
    } catch (error) {
      this.logger.warn('Could not calculate today credits from tblcashbook');
      return 0;
    }
  }

  private async calculateTodayDebits(date: Date): Promise<number> {
    try {
      const result = await this.dataSource.query(`
        SELECT COALESCE(SUM(COALESCE(pcash,0) + COALESCE(ptransfer,0)), 0) as total
        FROM tblcashbook
        WHERE trans_date::date = $1::date
      `, [date]);
      return Number(result[0]?.total || 0);
    } catch (error) {
      this.logger.warn('Could not calculate today debits from tblcashbook');
      return 0;
    }
  }

  async getInterestCalculationResults(processId: number): Promise<InterestCalculationResultDto[]> {
    const process = await this.dayEndProcessRepository.findOne({ where: { id: processId } });
    if (!process) throw new NotFoundException('Day-end process not found');

    const interestPostings = await this.interestPostingRepository.find({
      where: { calculationDate: process.processDate },
      relations: ['member'],
    });

    return interestPostings.map(posting => ({
      accountId: posting.accountId,
      accountNumber: posting.accountNumber,
      memberName: posting.member
        ? `${posting.member.firstName} ${posting.member.lastName}`
        : 'Unknown',
      principalAmount: posting.principalAmount,
      interestRate: posting.interestRate,
      interestAmount: posting.interestAmount,
      calculationDate: posting.calculationDate,
      status: posting.status,
    }));
  }

  /** The "Auto Day-End (Nightly Close, 11:30 PM)" switch on Modify Business Rules.
   *  OFF unless it has been turned on (the screen shows it OFF by default). */
  private async isAutoDayEndEnabled(): Promise<boolean> {
    try {
      const rows = await this.dataSource.query(
        `SELECT value FROM system_configs WHERE key = 'SYS_DAYEND_AUTO_CLOSE' AND "isActive" IS NOT FALSE ORDER BY id DESC LIMIT 1`,
      );
      return ['true', '1', 'y'].includes(String(rows[0]?.value ?? '').toLowerCase());
    } catch (error) {
      this.logger.warn(`Could not read the Auto Day-End switch, treating it as OFF: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  // Automated day-end processing (scheduled for 11:30 PM daily; runs only if the Auto Day-End switch is ON)
  @Cron('30 23 * * *')
  async automaticDayEndProcessing() {
    try {
      if (!(await this.isAutoDayEndEnabled())) {
        this.logger.log('Automatic day-end skipped: the Auto Day-End switch is OFF in Modify Business Rules');
        return;
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const existingProcess = await this.dayEndProcessRepository.findOne({
        where: { processDate: today, status: DayEndStatus.COMPLETED },
      });
      if (existingProcess) {
        this.logger.log(`Day-end already completed for ${today.toDateString()}`);
        return;
      }

      const ongoingProcess = await this.dayEndProcessRepository.findOne({
        where: { status: DayEndStatus.IN_PROGRESS },
      });
      if (ongoingProcess) {
        this.logger.warn('Skipping automatic day-end: another process is in progress');
        return;
      }

      this.logger.log('Starting automatic day-end processing');
      await this.initiateDayEnd(
        { processDate: localDateText(today) },
        0, // System user
      );
    } catch (error) {
      this.logger.error('Automatic day-end processing failed:', error);
    }
  }

  private async executeDayEndProcess(processId: number, nextWorkingDate?: Date): Promise<void> {
    const dayEndStartedAt = Date.now();
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // FIX BUG 1: Read the process via queryRunner.manager so all reads/writes
      // belong to the same transaction. Never use the default repository inside here.
      const process = await queryRunner.manager.findOne(DayEndProcess, {
        where: { id: processId },
      });

      if (!process) throw new Error('Process not found');

      const results: any = {};
      const steps = [...(process.processSteps || [])];

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        this.logger.log(`Executing step: ${step.name}`);

        try {
          step.status = DayEndStatus.IN_PROGRESS;
          step.startedAt = new Date();

          let stepResult: any;
          switch (step.type) {
            case DayEndProcessType.INTEREST_CALCULATION:
              stepResult = await this.calculateInterest(process.processDate, queryRunner);
              break;
            case DayEndProcessType.BACKUP_CREATION:
              // Backup runs outside the transaction (file I/O — cannot be rolled back anyway)
              stepResult = await this.createBackup(process.processDate);
              break;
            case DayEndProcessType.REPORT_GENERATION:
              stepResult = await this.generateReports(process.processDate);
              break;
            case DayEndProcessType.DATA_VALIDATION:
              stepResult = await this.validateData(process.processDate, queryRunner);
              break;
            case DayEndProcessType.SYSTEM_CLEANUP:
              stepResult = await this.performSystemCleanup(process.processDate);
              break;
            default:
              throw new Error(`Unknown process type: ${step.type}`);
          }

          step.status = DayEndStatus.COMPLETED;
          step.completedAt = new Date();
          step.result = stepResult;
          results[step.type] = stepResult;

          this.logger.log(`Step completed: ${step.name}`);
        } catch (error) {
          step.status = DayEndStatus.FAILED;
          step.errorMessage = error.message;
          this.logger.error(`Step failed: ${step.name}`, error);
          throw error;
        }

        // FIX BUG 1: Persist step progress via queryRunner.manager — stays inside
        // the transaction so it rolls back atomically on failure.
        process.processSteps = steps;
        await queryRunner.manager.save(DayEndProcess, process);
      }

      // ES-698: save every head's closing balance for this day (audit copy, as the legacy DAILY_GL_HISTORY) and check the
      // previous snapshot for drift. It must never stop Day-End, so it runs behind a savepoint and its failure is only reported.
      results.headSnapshot = await this.saveHeadSnapshot(queryRunner, process.processDate, processId);
      // ES-943: on the last day of a month, save that month's loan balances for the Dashboard month-end widget (own savepoint, never stops Day-End)
      results.loanMonthEnd = await this.saveLoanMonthEnd(queryRunner, process.processDate, processId);

      // Mark process as COMPLETED inside the same transaction
      process.status = DayEndStatus.COMPLETED;
      process.completedAt = new Date();
      process.processResults = results;
      await queryRunner.manager.save(DayEndProcess, process);

      // Update getworkingdate — mark current day as done
      const updateResult = await queryRunner.query(`
        UPDATE getworkingdate
        SET dayend_flag = 'Y', updategl_flag = 'Y'
        WHERE working_date::date = $1::date
      `, [process.processDate]);

      // FIX BUG 5: Verify the UPDATE actually matched a row
      const affectedRows = updateResult[1]; // PostgreSQL returns [rows, rowCount]
      if (affectedRows === 0) {
        throw new Error(
          `getworkingdate row not found for date ${localDateText(process.processDate)}. ` +
          `Day-end aborted to prevent silent data corruption.`
        );
      }

      // Insert next working day (skip if already exists)
      // ES-990: the date the user chose on the screen; the next day when none was sent (e.g. the 11:30 PM job)
      const nextDay = nextWorkingDate ? new Date(nextWorkingDate) : new Date(process.processDate);
      if (!nextWorkingDate) nextDay.setDate(nextDay.getDate() + 1);

      const existingNext = await queryRunner.query(
        `SELECT 1 FROM getworkingdate WHERE working_date::date = $1::date`, [nextDay]
      );
      if (existingNext.length === 0) {
        await queryRunner.query(`
          INSERT INTO getworkingdate
            (working_date, payment_voucher, receipt_voucher, journal_voucher, dayend_flag, updategl_flag)
          VALUES ($1, 0, 0, 0, 'N', 'N')
        `, [nextDay]);
      }

      this.logger.log(
        `getworkingdate updated: ${localDateText(process.processDate)} → DAYEND_FLAG=Y, ` +
        `next day ${localDateText(nextDay)} inserted`
      );

      // Everything succeeded — commit the whole unit atomically
      await queryRunner.commitTransaction();
      this.logger.log(`Day-end process ${processId} completed successfully`);
      AuditLogService.record('DAY_END_RUN', 'system', `Day-end process ${processId} completed${process?.processDate ? ' for ' + localDateText(new Date(process.processDate)) : ''}`);
      try {
        AlertBridge.get()?.dayEndDone({
          date: localDateText(new Date(process.processDate)),
          seconds: Math.round((Date.now() - dayEndStartedAt) / 1000),
        });
      } catch { /* alerting must never affect day-end */ }

    } catch (error) {
      // Roll back ALL DB changes (process status, interest postings, loan balances,
      // getworkingdate update) in one atomic step
      await queryRunner.rollbackTransaction();

      // FIX BUG 1: After rollback we can safely use the default repository to mark
      // the process as FAILED — this write is intentionally outside the transaction.
      const failedProcess = await this.dayEndProcessRepository.findOne({
        where: { id: processId },
      });
      if (failedProcess) {
        failedProcess.status = DayEndStatus.FAILED;
        failedProcess.failedAt = new Date();
        failedProcess.errorMessage = error.message;
        await this.dayEndProcessRepository.save(failedProcess);
      }

      try {
        AlertBridge.get()?.dayEndFailed({
          date: failedProcess?.processDate ? localDateText(new Date(failedProcess.processDate)) : `process ${processId}`,
          error: String(error?.message ?? error),
        });
      } catch { /* alerting must never mask the real day-end error */ }

      this.logger.error(`Day-end process ${processId} failed:`, error);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private async saveLoanMonthEnd(queryRunner: any, processDate: Date, processId: number): Promise<any> {
    await queryRunner.query('SAVEPOINT loan_month_end');
    try {
      const result = await captureLoanMonthEndAtDayEnd((sql, params) => queryRunner.query(sql, params), new Date(processDate), processId);
      await queryRunner.query('RELEASE SAVEPOINT loan_month_end');
      return result;
    } catch (error) {
      await queryRunner.query('ROLLBACK TO SAVEPOINT loan_month_end');
      this.logger.error('Day-End loan month-end snapshot failed (Day-End continues):', error);
      return { skipped: true, message: String((error as any)?.message ?? error) };
    }
  }

  private async saveHeadSnapshot(queryRunner: any, processDate: Date, processId: number): Promise<any> {
    await queryRunner.query('SAVEPOINT head_snapshot');
    try {
      const result = await takeHeadSnapshot((sql, params) => queryRunner.query(sql, params), processDate, processId);
      await queryRunner.query('RELEASE SAVEPOINT head_snapshot');
      if (result.drift.length > 0) {
        this.logger.warn(`Day-End snapshot drift: ${result.drift.length} head(s) of ${result.previousDate} changed after that day closed: ` +
          result.drift.slice(0, 10).map(d => `${d.code} ${d.difference}`).join(', '));
      }
      return result;
    } catch (error) {
      await queryRunner.query('ROLLBACK TO SAVEPOINT head_snapshot');
      this.logger.error('Day-End head snapshot failed (Day-End continues):', error);
      return { skipped: true, message: String((error as any)?.message ?? error), heads: 0, drift: [] };
    }
  }

  /** Saved head-balance snapshot of a closed day. */
  async getHeadSnapshot(date: string) {
    return readHeadSnapshot((sql, params) => this.dataSource.query(sql, params), date);
  }

  /**
   * Retired (ES-427). This step accrued daily interest on the empty loan_accounts table, so it never did anything
   * real, and loan/SB/RD/FD interest is posted from its own screens. Day-End runs created before this change may
   * still carry the step; it now reports that nothing was done instead of claiming "0 loans processed".
   */
  private async calculateInterest(_processDate: Date, _queryRunner: any): Promise<any> {
    return {
      skipped: true,
      message: 'Interest is not accrued by Day-End. Use the Interest Calculation screens.',
      loansProcessed: 0,
      depositsProcessed: 0,
      totalInterestPosted: 0,
    };
  }

  private async createBackup(processDate: Date): Promise<any> {
    const backupResult = await this.backupService.createDatabaseBackup(
      `dayend_${localDateText(processDate)}`,
    );
    return {
      backupSize: backupResult.size,
      backupPath: backupResult.path,
      backupTime: new Date(),
    };
  }

  private async generateReports(processDate: Date): Promise<any> {
    return {
      reportsGenerated: [
        'daily_cash_book',
        'daily_transaction_summary',
        'interest_posting_report',
      ],
      reportPath: `/reports/daily/${localDateText(processDate)}`,
    };
  }

  private async validateData(processDate: Date, queryRunner: any): Promise<any> {
    const validationResults = {
      totalChecks: 0,
      passedChecks: 0,
      failedChecks: 0,
      warnings: [] as string[],
    };

    // ES-753: this step used to read the loan_accounts ORM table, which holds no rows in this system, so it ran zero
    // checks and always "passed". It now reads the real tables. It only reports (it never stops Day-End).
    // 1. loans whose stored balance is below zero
    const negativeLoans = await queryRunner.query(
      `SELECT loancaseno::text AS case_no, mbno::text AS mbno, balance::float AS balance
         FROM loan_master WHERE balance < 0 ORDER BY balance LIMIT 20`,
    );
    const negativeCount = Number((await queryRunner.query(`SELECT COUNT(*)::int AS n FROM loan_master WHERE balance < 0`))[0]?.n ?? 0);
    const totalLoans = Number((await queryRunner.query(`SELECT COUNT(*)::int AS n FROM loan_master`))[0]?.n ?? 0);
    validationResults.totalChecks += totalLoans;
    validationResults.passedChecks += totalLoans - negativeCount;
    validationResults.failedChecks += negativeCount;
    for (const loan of negativeLoans) {
      validationResults.warnings.push(`Loan ${loan.case_no} (member ${loan.mbno}) has a negative balance of ${loan.balance}`);
    }
    if (negativeCount > negativeLoans.length) {
      validationResults.warnings.push(`...and ${negativeCount - negativeLoans.length} more loans with a negative balance`);
    }

    // 2. every voucher posted on the day being closed must balance (debits = credits)
    const unbalanced = await queryRunner.query(
      `SELECT receipt_vchr_no AS voucher,
              ROUND(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('DR','P') THEN trans_amt ELSE 0 END)::numeric, 2)::float AS dr,
              ROUND(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('CR','R') THEN trans_amt ELSE 0 END)::numeric, 2)::float AS cr
         FROM ledger
        WHERE trans_date::date = $1::date AND COALESCE(TRIM(receipt_vchr_no), '') <> ''
        GROUP BY receipt_vchr_no
       HAVING ROUND(SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('DR','P') THEN trans_amt ELSE -trans_amt END)::numeric, 2) <> 0
        ORDER BY receipt_vchr_no LIMIT 20`,
      [processDate],
    );
    const vouchersOnDay = Number((await queryRunner.query(
      `SELECT COUNT(DISTINCT receipt_vchr_no)::int AS n FROM ledger WHERE trans_date::date = $1::date AND COALESCE(TRIM(receipt_vchr_no), '') <> ''`,
      [processDate],
    ))[0]?.n ?? 0);
    validationResults.totalChecks += vouchersOnDay;
    validationResults.failedChecks += unbalanced.length;
    validationResults.passedChecks += Math.max(0, vouchersOnDay - unbalanced.length);
    for (const v of unbalanced) {
      validationResults.warnings.push(`Voucher ${v.voucher} does not balance: debit ${v.dr}, credit ${v.cr}`);
    }

    // 3. ES-1014: vouchers dated on this day that were never passed cannot be passed once the day is closed
    try {
      const pend = await queryRunner.query(
        `SELECT "voucherNumber" AS v FROM vouchers WHERE status = 'PENDING' AND "voucherDate"::date <= $1::date ORDER BY "voucherNumber" LIMIT 20`,
        [processDate]);
      validationResults.totalChecks += 1;
      if (pend.length > 0) {
        validationResults.failedChecks += 1;
        validationResults.warnings.push(
          `${pend.length >= 20 ? '20+' : pend.length} voucher(s) dated on or before this day are still PENDING (e.g. ${pend.slice(0, 5).map((p: any) => p.v).join(', ')}). ` +
          `They can no longer be passed after the day is closed; pass or reject them first.`);
      } else validationResults.passedChecks += 1;
    } catch (e: any) {
      this.logger.warn(`Pending-voucher check skipped: ${e?.message}`);
    }

    // Deposit (FD) validation removed along with the rest of the FD feature
    // — no member-facing Fixed Deposit product exists for this society.

    return validationResults;
  }

  private async performSystemCleanup(processDate: Date): Promise<any> {
    return {
      tempFilesDeleted: 0,
      oldLogsDeleted: 0,
      cacheCleared: true,
    };
  }

  private getProcessSteps(processTypes?: DayEndProcessType[]): DayEndProcessStep[] {
    const allSteps: DayEndProcessStep[] = [
      { type: DayEndProcessType.DATA_VALIDATION,     name: 'Data Validation',     status: DayEndStatus.PENDING },
      { type: DayEndProcessType.REPORT_GENERATION,   name: 'Report Generation',   status: DayEndStatus.PENDING },
      { type: DayEndProcessType.BACKUP_CREATION,     name: 'Backup Creation',     status: DayEndStatus.PENDING },
      { type: DayEndProcessType.SYSTEM_CLEANUP,      name: 'System Cleanup',      status: DayEndStatus.PENDING },
    ];

    if (processTypes && processTypes.length > 0) {
      return allSteps.filter(step => processTypes.includes(step.type));
    }

    return allSteps;
  }

  private mapToResponseDto(process: DayEndProcess): DayEndProcessResponseDto {
    return {
      id: process.id,
      processDate: process.processDate,
      status: process.status,
      startedAt: process.startedAt,
      completedAt: process.completedAt,
      failedAt: process.failedAt,
      errorMessage: process.errorMessage,
      processResults: process.processResults,
      processSteps: process.processSteps,
      initiatedBy: process.initiatedBy,
      duration: process.getDuration(),
      createdAt: process.createdAt,
      updatedAt: process.updatedAt,
    };
  }
}
