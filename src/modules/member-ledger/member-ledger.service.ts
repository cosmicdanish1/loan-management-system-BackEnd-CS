import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { loanHeadOpeningSql } from '../loan/loan-opening-balance';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DataSource } from 'typeorm';
import { Ledger } from './entities/ledger.entity';
import { MemberMaster } from '../member/entities/member-master.entity';
import { HeadMaster } from '../consolidation/entities/head-master.entity';
import { ReportHeadOrderService } from '../report-head-order/report-head-order.service';
import { joinName } from '../shared/utils/name-utils';
import {
  GetMemberLedgerDto,
  MemberLedgerSummaryDto,
  MemberLedgerEntryDto,
  HeadMasterDto,
  ValidateMemberDto,
  GetMemberDetailLedgerDto,
  MemberDetailLedgerSummaryDto,
  MemberLedgerContextDto
} from './dto/member-ledger.dto';

/** Money rounded to paise, so sums of decimal amounts do not drift (0.1 + 0.2 = 0.3) */
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

@Injectable()
export class MemberLedgerService {
  private readonly logger = new Logger(MemberLedgerService.name);

  constructor(
    @InjectRepository(Ledger)
    private ledgerRepository: Repository<Ledger>,
    @InjectRepository(MemberMaster)
    private memberRepository: Repository<MemberMaster>,
    @InjectRepository(HeadMaster)
    private headMasterRepository: Repository<HeadMaster>,
    private dataSource: DataSource,
    private headOrder: ReportHeadOrderService,
  ) { }

  async getMemberLedgerReport(dto: GetMemberLedgerDto): Promise<MemberLedgerSummaryDto> {
    try {
      // Keep memberNumber as string to match database numeric type
      const memberNumberStr = dto.memberNumber.toString();
      const fromDate = new Date(dto.fromDate);
      const toDate = new Date(dto.toDate);
      if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
        throw new BadRequestException('fromDate and toDate must be valid dates');
      }
      if (fromDate > toDate) throw new BadRequestException('fromDate cannot be after toDate');

      // Set time boundaries
      const startOfDay = new Date(fromDate);
      startOfDay.setHours(0, 0, 0, 0);

      const endOfDay = new Date(toDate);
      endOfDay.setHours(23, 59, 59, 999);

      // Validate member exists - use string comparison for numeric column
      const member = await this.memberRepository.findOne({
        where: { mbno: memberNumberStr }
      });

      if (!member) {
        throw new NotFoundException(`Member with number ${dto.memberNumber} not found`);
      }

      // Get head name
      const headMaster = await this.headMasterRepository.findOne({
        where: { code: dto.headCode }
      });

      // ES-944: an unknown head code is a 404, not echoed back as if it were a head name
      if (!headMaster) throw new NotFoundException(`Head code ${dto.headCode} not found`);
      const headName = headMaster.head_name || dto.headCode;

      // Get ledger entries for the member, head, and date range
      // FIX: Use string comparison for numeric mbno column
      // ES-47: raw rows — the Ledger entity's key (trans_no) is not unique, so getMany() merged
      // rows that share a trans_no and silently dropped them from the report.
      const ledgerEntries = (await this.ledgerRepository
        .createQueryBuilder('l')
        .select([
          'l.trans_no AS trans_no', 'l.trans_date AS trans_date', 'l.trans_type AS trans_type',
          'l.trans_amt AS trans_amt', 'l.receipt_vchr_no AS receipt_vchr_no', 'l.narration AS narration',
          'l.username AS username',
        ])
        .where('l.mbno = :memberNumber', { memberNumber: memberNumberStr })
        .andWhere('l.code = :headCode', { headCode: dto.headCode })
        .andWhere('l.trans_date >= :startDate AND l.trans_date <= :endDate', {
          startDate: startOfDay,
          endDate: endOfDay
        })
        .orderBy('l.trans_date', 'ASC')
        .addOrderBy('l.trans_no', 'ASC')
        .addOrderBy('l.ledgerid', 'ASC')
        .getRawMany()) as Array<{
          trans_no: any; trans_date: Date; trans_type: string; trans_amt: any;
          receipt_vchr_no: string; narration: string; username: string;
        }>;

      // Calculate opening balance (transactions before the from date)
      // ES-705: plus the balance the member carried into the ledger (fundsmaster opening), as the legacy report and the
      // Member Detail Ledger (ES-576) do. Only RD/CD, share, FRS and FRS 2 have one; every other head adds 0.
      const fundsOpening = await this.getFundsOpeningBalances(memberNumberStr);
      const openingBalance = round2(
        (await this.calculateOpeningBalance(memberNumberStr, dto.headCode, startOfDay)) + (fundsOpening[dto.headCode] || 0),
      );

      // Transform ledger entries
      let runningBalance = openingBalance;
      const entries: MemberLedgerEntryDto[] = ledgerEntries.map(entry => {
        const amount = this.parseMoneyAmount(entry.trans_amt.toString());
        const direction = this.normalizeLedgerDirection(entry.trans_type);

        // Update running balance
        // rounded to paise at every step so 0.10 + 0.20 is 0.30, not 0.30000000000000004
        if (direction === 'CR') {
          runningBalance = round2(runningBalance + amount);
        } else {
          runningBalance = round2(runningBalance - amount);
        }

        return {
          transactionNo: entry.trans_no,
          transactionDate: entry.trans_date,
          voucherNo: entry.receipt_vchr_no || '',
          narration: entry.narration || '',
          debit: direction === 'DR' ? amount : 0,
          credit: direction === 'CR' ? amount : 0,
          balance: runningBalance,
          transactionType: direction,
          username: entry.username || ''
        };
      });

      // Calculate totals
      const totalDebits = round2(entries.reduce((sum, entry) => sum + entry.debit, 0));
      const totalCredits = round2(entries.reduce((sum, entry) => sum + entry.credit, 0));
      const closingBalance = round2(openingBalance + totalCredits - totalDebits);

      // empty name parts are skipped, so a member without a middle name has single spaces
      const memberName = [member.f_name, member.m_name, member.l_name].map((n) => (n || '').toString().trim()).filter(Boolean).join(' ');

      return {
        memberNumber: dto.memberNumber,
        memberName,
        headCode: dto.headCode,
        headName,
        fromDate: dto.fromDate,
        toDate: dto.toDate,
        openingBalance: round2(openingBalance),
        totalDebits,
        totalCredits,
        closingBalance,
        entries,
        totalTransactions: entries.length
      };

    } catch (error) {
      this.logger.error('Error generating member ledger report:', error);
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }
      throw new Error('Failed to generate member ledger report');
    }
  }

  /**
   * ES-576: the balances a member carried into the ledger, held in fundsmaster (not as ledger rows), by GL head:
   * L1004 RD/CD (CDOPBAL), L1001 share (SHAREOPBAL), L1002 FRS (MDOPBAL), L1045 FRS 2 (MD1_OPBAL). A member with no
   * fundsmaster row simply has no opening (all zero).
   */
  private async getFundsOpeningBalances(memberNo: string): Promise<Record<string, number>> {
    const rows = await this.dataSource.query(
      `SELECT COALESCE(MAX(cdopbal), 0) AS cd, COALESCE(MAX(shareopbal), 0) AS share,
              COALESCE(MAX(mdopbal), 0) AS md, COALESCE(MAX(md1_opbal), 0) AS md1
         FROM fundsmaster WHERE mbno::numeric = $1::numeric`,
      [memberNo],
    );
    const r = Array.isArray(rows) ? rows[0] : undefined;
    return {
      L1004: round2(Number(r?.cd) || 0),
      L1001: round2(Number(r?.share) || 0),
      L1002: round2(Number(r?.md) || 0),
      L1045: round2(Number(r?.md1) || 0),
    };
  }

  async getMemberDetailLedgerReport(dto: GetMemberDetailLedgerDto): Promise<MemberDetailLedgerSummaryDto> {
    try {
      // Keep memberNumber as string to match database numeric type
      const memberNumberStr = dto.memberNumber.toString();
      const fromDate = new Date(dto.fromDate);
      const toDate = new Date(dto.toDate);

      const startOfDay = new Date(fromDate);
      startOfDay.setHours(0, 0, 0, 0);

      const endOfDay = new Date(toDate);
      endOfDay.setHours(23, 59, 59, 999);

      // Validate member - use string comparison for numeric column
      const member = await this.memberRepository.findOne({
        where: { mbno: memberNumberStr }
      });

      if (!member) {
        throw new NotFoundException(`Member with number ${dto.memberNumber} not found`);
      }

      // Query raw logic as requested:
      // Join ledger with headmaster to get head_name
      // Filter by member_code and date range
      // Order by trans_date, voucher_no
      // FIX: Use string comparison for numeric mbno column
      const rawEntries = await this.ledgerRepository
        .createQueryBuilder('l')
        .leftJoinAndMapOne('l.head', HeadMaster, 'h', 'l.code = h.code')
        .where('l.mbno = :memberNumber', { memberNumber: memberNumberStr })
        .andWhere('l.trans_date >= :startDate AND l.trans_date <= :endDate', {
          startDate: startOfDay,
          endDate: endOfDay
        })
        .orderBy('l.trans_date', 'ASC')
        .addOrderBy('l.receipt_vchr_no', 'ASC') // voucher_no
        .select([
          'l.trans_date',
          'h.head_name',
          'l.receipt_vchr_no',
          'l.narration',
          'l.trans_amt',
          'l.trans_type',
          'l.code', // head_code
          'l.acc_type'
        ])
        .getRawMany();

      // Heads print in the configured Report Head Order (ES-57); within a head the date/voucher order above is kept.
      const orderedEntries = await this.headOrder.sortByHeadOrder(rawEntries, (e: any) => e.l_code);

      const openingRows = await this.dataSource.query(`
        SELECT code, COALESCE(SUM(CASE
          WHEN trans_type IN ('CR', 'R') THEN trans_amt
          WHEN trans_type IN ('DR', 'P') THEN -trans_amt
          ELSE 0
        END), 0) AS opening
        FROM ledger
        WHERE mbno = $1::numeric AND trans_date < $2
        GROUP BY code
      `, [memberNumberStr, startOfDay]);
      const openingByCode: Record<string, number> = Object.fromEntries(
        openingRows.map((r: any) => [r.code, Number(r.opening) || 0]),
      );
      // ES-576: the balance a member carried into the ledger (fundsmaster opening) is part of every head's opening, as in
      // the legacy report. Without it RD/CD, share and FRS balances were short by that amount on every row.
      const fundsOpening = await this.getFundsOpeningBalances(memberNumberStr);
      for (const [code, amount] of Object.entries(fundsOpening)) {
        if (amount) openingByCode[code] = round2((openingByCode[code] || 0) + amount);
      }

      // Loan account balances are principal outstanding. The generic ledger
      // contains full EMI credits, so its credit-minus-debit running total is
      // not a loan balance. Reuse the component-based reconstruction used by
      // the columnar report and expose the per-date balance to this legacy UI.
      const columnar = await this.getMemberColumnarLedgerReport(dto);
      const balanceByDate = new Map<string, { ltl: number; emer: number }>();
      for (const row of columnar.rows) {
        balanceByDate.set(String(row.date), { ltl: Number(row.ltl.bal) || 0, emer: Number(row.emer.bal) || 0 });
      }
      const dateKey = (value: any) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date(value));

      // Transform to DTO
      const entries = orderedEntries.map(entry => {
        const amount = typeof entry.l_trans_amt === 'number' ? entry.l_trans_amt : parseFloat(entry.l_trans_amt);
        const direction = this.normalizeLedgerDirection(entry.l_trans_type);
        const debit = direction === 'DR' ? amount : 0;
        const credit = direction === 'CR' ? amount : 0;
        const isRegularLoan = entry.l_acc_type === 'RLN';
        const isEmergencyLoan = entry.l_acc_type === 'ALN' || entry.l_acc_type === 'ELN';
        const loanBalances = balanceByDate.get(dateKey(entry.l_trans_date));
        if (isRegularLoan) openingByCode[entry.l_code] = -columnar.opening.ltl;
        if (isEmergencyLoan) openingByCode[entry.l_code] = -columnar.opening.emer;

        return {
          date: entry.l_trans_date,
          accountHead: entry.h_head_name || 'Unknown Head',
          voucherNo: entry.l_receipt_vchr_no,
          particulars: entry.l_narration,
          debit: debit,
          credit: credit,
          code: entry.l_code,
          // Negative means outstanding debit balance in this legacy report.
          balance: isRegularLoan ? -(loanBalances?.ltl || 0) :
            isEmergencyLoan ? -(loanBalances?.emer || 0) : undefined,
        };
      });

      const totalDebits = entries.reduce((sum, e) => sum + e.debit, 0);
      const totalCredits = entries.reduce((sum, e) => sum + e.credit, 0);
      const memberName = joinName(member.f_name, member.m_name, member.l_name);
      // The legacy heading names the member's office ("Office :- [1]BHILAI"); it was printed empty ("[]")
      const officeRows = await this.dataSource.query(
        `SELECT officeno, name FROM division_master WHERE officeno = $1 AND wingno::text = $2::text LIMIT 1`,
        [member.officeno, member.wingno],
      );
      const officeRow = Array.isArray(officeRows) && officeRows[0] && officeRows[0].officeno != null ? officeRows[0] : undefined;

      return {
        memberNumber: dto.memberNumber,
        memberName,
        officeNo: officeRow ? String(officeRow.officeno) : (member.officeno != null ? String(member.officeno) : ''),
        officeName: officeRow ? String(officeRow.name ?? '').trim() : '',
        fromDate: dto.fromDate,
        toDate: dto.toDate,
        openingByCode,
        entries,
        totalDebits,
        totalCredits
      };

    } catch (error) {
      this.logger.error('Error generating member detail ledger report:', error);
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new Error('Failed to generate member detail ledger report');
    }
  }

  /**
   * Legacy four-column member ledger. Loan balances are reconstructed from
   * principal movements, not from the full EMI amount in `ledger`.
   */
  async getMemberColumnarLedgerReport(dto: GetMemberDetailLedgerDto): Promise<any> {
    const memberNo = dto.memberNumber.toString();
    const member = await this.memberRepository.findOne({ where: { mbno: memberNo } });
    if (!member) throw new NotFoundException(`Member with number ${dto.memberNumber} not found`);

    const start = dto.fromDate;
    const end = dto.toDate;
    const raw = await this.dataSource.query(`
      SELECT to_char(trans_date::date, 'YYYY-MM-DD') AS date_key, trans_type, trans_amt, acc_type, code
      FROM ledger
      WHERE mbno = $1::numeric AND trans_date::date <= $2::date
      ORDER BY trans_date ASC, ledgerid ASC
    `, [memberNo, end]);
    // This is an account ledger report: its running loan balances must follow
    // the posted ledger transactions (including payroll collected during a
    // slot-delay window), exactly as the legacy ledger does. Schedule-level
    // allocation flags belong to closure/schedule calculations and must not
    // rewrite the historical account balance shown here.
    // Some migrated member accounts begin with a legacy opening principal in
    // loan_master.openbalance rather than a corresponding ledger disbursement
    // row. Seed that account-level opening amount before replaying posted
    // movements; without it, repayments can drive the running balance below
    // zero and make the displayed balance appear to grow with each EMI.
    // One opening per loan type, counted once (see loan-opening-balance.ts): legacy repeats the carried-forward balance on every
    // year-end case, so adding all cases counted the same debt twice.
    const openingBalances = await this.dataSource.query(`
      SELECT ${loanHeadOpeningSql('$1::numeric', 'true')} AS ltl,
             ${loanHeadOpeningSql('$1::numeric', 'false')} AS emer
    `, [memberNo]);
    const openingLoan = {
      ltl: Number(openingBalances[0]?.ltl) || 0,
      emer: Number(openingBalances[0]?.emer) || 0,
    };
    // ES-973: closing starts from the same opening seed as the opening column, then adds every ledger movement
    const closingLoan = { ltl: openingLoan.ltl, emer: openingLoan.emer };
    const loanDailyEffects = new Map<string, { ltl: number; emer: number }>();
    for (const item of raw) {
      const bucket = item.acc_type === 'RLN' ? 'ltl' :
        (item.acc_type === 'ALN' || item.acc_type === 'ELN') ? 'emer' : null;
      if (!bucket) continue;

      // Loan debits increase outstanding; credits (including payroll-lag
      // receipts) decrease the posted account balance.
      const amount = Number(item.trans_amt || 0);
        const direction = this.normalizeLedgerDirection(item.trans_type);
        const effect = direction === 'DR' ? amount : -amount;
      closingLoan[bucket] += effect;
      if (String(item.date_key) < start) {
        openingLoan[bucket] += effect;
      } else {
        const daily = loanDailyEffects.get(String(item.date_key)) || { ltl: 0, emer: 0 };
        daily[bucket] += effect;
        loanDailyEffects.set(String(item.date_key), daily);
      }
    }

    const dates = Array.from(new Set(raw.filter((r: any) => r.date_key >= start).map((r: any) => String(r.date_key)))).sort();
    const balanceFor = (accType: string, predicate: (row: any) => boolean = () => true) =>
      raw.reduce((sum: number, row: any) => {
        if (row.acc_type !== accType || !predicate(row)) return sum;
        const amount = Number(row.trans_amt || 0);
        const direction = this.normalizeLedgerDirection(row.trans_type);
        return sum + (direction === 'CR' ? amount : -amount);
      }, 0);
    // ES-576: add the opening the member carried into the ledger (fundsmaster) to the share and RD/CD columns
    const fundsOpening = await this.getFundsOpeningBalances(memberNo);
    const carried = { share: fundsOpening.L1001 || 0, cd: fundsOpening.L1004 || 0 };
    const openingShare = round2(carried.share + balanceFor('SHR', row => String(row.date_key) < start));
    const openingCd = round2(carried.cd + balanceFor('CD', row => String(row.date_key) < start));
    const closingShare = round2(carried.share + balanceFor('SHR'));
    const closingCd = round2(carried.cd + balanceFor('CD'));
    const empty = () => ({ dr: 0, cr: 0, bal: null as number | null });
    const runningLoan = { ...openingLoan };
    const rows = dates.map(date => {
      const cells: any = { share: empty(), ltl: empty(), emer: empty(), cd: empty() };
      const loanEffect = loanDailyEffects.get(String(date));
      if (loanEffect) {
        runningLoan.ltl += loanEffect.ltl;
        runningLoan.emer += loanEffect.emer;
      }
      for (const item of raw.filter((r: any) => String(r.date_key) === date)) {
        const amount = Number(item.trans_amt || 0);
        const bucket = item.acc_type === 'SHR' ? 'share' : item.acc_type === 'RLN' ? 'ltl' :
          (item.acc_type === 'ALN' || item.acc_type === 'ELN') ? 'emer' : item.acc_type === 'CD' ? 'cd' : null;
        if (!bucket) continue;
        const direction = this.normalizeLedgerDirection(item.trans_type);
        if (direction === 'DR') cells[bucket].dr += amount; else cells[bucket].cr += amount;
      }
      cells.ltl.bal = runningLoan.ltl;
      cells.emer.bal = runningLoan.emer;
      for (const bucket of ['share', 'cd'] as const) {
        const before = raw.filter((r: any) => String(r.date_key) <= date && (r.acc_type === (bucket === 'share' ? 'SHR' : 'CD')))
          .reduce((sum: number, r: any) => {
            const direction = this.normalizeLedgerDirection(r.trans_type);
            return sum + (direction === 'CR' ? 1 : -1) * Number(r.trans_amt || 0);
          }, carried[bucket]);
        cells[bucket].bal = round2(before);
      }
      return { date, ...cells };
    });

    return {
      memberNumber: memberNo,
      memberName: joinName(member.f_name, member.m_name, member.l_name),
      fromDate: start, toDate: end,
      opening: { share: openingShare, ltl: openingLoan.ltl, emer: openingLoan.emer, cd: openingCd },
      closing: {
        share: closingShare,
        ltl: closingLoan.ltl, emer: closingLoan.emer,
        cd: closingCd,
      },
      rows,
    };
  }

  async validateMember(dto: ValidateMemberDto): Promise<{
    exists: boolean;
    memberName?: string;
    memberNumber: string;
  }> {
    try {
      // Use string comparison for numeric mbno column
      const memberNumberStr = dto.memberNumber.toString();
      const member = await this.memberRepository.findOne({
        where: { mbno: memberNumberStr }
      });

      if (member) {
        const memberName = joinName(member.f_name, member.m_name, member.l_name);
        return {
          exists: true,
          memberName,
          memberNumber: dto.memberNumber
        };
      }

      return {
        exists: false,
        memberNumber: dto.memberNumber
      };

    } catch (error) {
      this.logger.error('Error validating member:', error);
      return {
        exists: false,
        memberNumber: dto.memberNumber
      };
    }
  }

  async getHeadMasters(): Promise<HeadMasterDto[]> {
    try {
      const heads = await this.headMasterRepository
        .createQueryBuilder('h')
        .select(['h.code', 'h.head_name'])
        .orderBy('h.code', 'ASC')
        .getMany();

      return heads.map(head => ({
        code: head.code,
        headName: head.head_name || head.code
      }));

    } catch (error) {
      this.logger.error('Error fetching head masters:', error);
      return [];
    }
  }

  private async calculateOpeningBalance(
    memberNumberStr: string,
    headCode: string,
    beforeDate: Date
  ): Promise<number> {
    // Fail the report rather than presenting a failed opening-balance query as zero.
    // ES-47: raw rows — getMany() on this entity merged rows sharing a trans_no, understating the balance.
    const entries = await this.ledgerRepository
      .createQueryBuilder('l')
      .select(['l.trans_type AS trans_type', 'l.trans_amt AS trans_amt'])
      .where('l.mbno = :memberNumber', { memberNumber: memberNumberStr })
      .andWhere('l.code = :headCode', { headCode })
      .andWhere('l.trans_date < :beforeDate', { beforeDate })
      .getRawMany() as Array<{ trans_type: string; trans_amt: any }>;

    let balance = 0;
    for (const entry of entries) {
      const amount = this.parseMoneyAmount(entry.trans_amt.toString());
      if (this.normalizeLedgerDirection(entry.trans_type) === 'CR') {
        balance += amount;
      } else {
        balance -= amount;
      }
    }

    return balance;
  }

  async getMemberLedgerContext(dto: ValidateMemberDto): Promise<MemberLedgerContextDto> {
    const memberNumber = dto.memberNumber.trim();
    const member = await this.memberRepository.findOne({ where: { mbno: memberNumber } });
    const memberName = member
      ? [member.f_name, member.m_name, member.l_name].filter(Boolean).join(' ')
      : undefined;

    const rows: Array<{
      code: string;
      headName: string;
      transactionCount: number | string;
      minDate: string | null;
      maxDate: string | null;
    }> = await this.dataSource.query(`
      WITH member_ledger AS (
        SELECT code, COUNT(*)::int AS transaction_count
        FROM ledger
        WHERE mbno = $1::numeric
        GROUP BY code
      ),
      member_bounds AS (
        SELECT to_char(MIN(trans_date)::date, 'YYYY-MM-DD') AS min_date,
               to_char(MAX(trans_date)::date, 'YYYY-MM-DD') AS max_date
        FROM ledger
        WHERE mbno = $1::numeric
      ),
      all_codes AS (
        SELECT code FROM headmaster
        UNION
        SELECT code FROM member_ledger
      )
      SELECT c.code,
             COALESCE(h.head_name, c.code) AS "headName",
             COALESCE(ml.transaction_count, 0)::int AS "transactionCount",
             mb.min_date AS "minDate",
             mb.max_date AS "maxDate"
      FROM all_codes c
      LEFT JOIN headmaster h ON h.code = c.code
      LEFT JOIN member_ledger ml ON ml.code = c.code
      CROSS JOIN member_bounds mb
      ORDER BY c.code
    `, [memberNumber]);

    return {
      exists: Boolean(member),
      memberName,
      memberNumber,
      minDate: rows[0]?.minDate ?? null,
      maxDate: rows[0]?.maxDate ?? null,
      heads: (await this.headOrder.sortByHeadOrder(rows, row => row.code)).map(row => ({
        code: row.code,
        headName: row.headName || row.code,
        transactionCount: Number(row.transactionCount) || 0,
        hasData: Number(row.transactionCount) > 0,
      })),
    };
  }

  private normalizeLedgerDirection(value: string): 'CR' | 'DR' {
    const type = String(value || '').toUpperCase();
    if (type === 'CR' || type === 'R') return 'CR';
    if (type === 'DR' || type === 'P') return 'DR';
    throw new Error(`Unsupported member-ledger transaction type: ${type || '(blank)'}`);
  }

  private parseMoneyAmount(moneyValue: string): number {
    if (!moneyValue) return 0;
    const cleanValue = moneyValue.toString().replace(/[$₹,?]/g, '').trim();
    return parseFloat(cleanValue) || 0;
  }


}
