import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Like, Between, In, SelectQueryBuilder } from 'typeorm';
import { Member } from '../../member/entities/member.entity';
import { LoanAccount } from '../../loan/entities/loan-account.entity';
import { FixedDeposit } from '../../deposit/entities/fixed-deposit.entity';
import { Transaction } from '../../transaction/entities/transaction.entity';
import { 
  SearchFiltersDto, 
  GlobalSearchDto, 
  SearchResult, 
  GlobalSearchResult,
  SearchEntityType 
} from '../dto/search.dto';

/** ES-926: a typed % _ \ is searched as itself (they are LIKE wildcards), so '%' no longer lists every member. */
export const likeTerm = (v: string): string => `%${String(v).replace(/[\\%_]/g, '\\$&')}%`;

@Injectable()
export class SearchService {
  constructor(
    @InjectRepository(Member)
    private memberRepository: Repository<Member>,
    @InjectRepository(LoanAccount)
    private loanRepository: Repository<LoanAccount>,
    @InjectRepository(FixedDeposit)
    private depositRepository: Repository<FixedDeposit>,
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
  ) {}

  async globalSearch(searchDto: GlobalSearchDto): Promise<GlobalSearchResult> {
    const { query, entityType, page = 1, limit = 10 } = searchDto;

    const result: GlobalSearchResult = {
      members: { data: [], total: 0, page, limit, totalPages: 0 },
      loans: { data: [], total: 0, page, limit, totalPages: 0 },
      deposits: { data: [], total: 0, page, limit, totalPages: 0 },
      transactions: { data: [], total: 0, page, limit, totalPages: 0 },
      totalResults: 0,
    };

    if (entityType === SearchEntityType.ALL || entityType === SearchEntityType.MEMBER) {
      result.members = await this.searchMembers({ query, page, limit });
    }

    if (entityType === SearchEntityType.ALL || entityType === SearchEntityType.LOAN) {
      result.loans = await this.searchLoans({ query, page, limit });
    }

    if (entityType === SearchEntityType.ALL || entityType === SearchEntityType.DEPOSIT) {
      result.deposits = await this.searchDeposits({ query, page, limit });
    }

    if (entityType === SearchEntityType.ALL || entityType === SearchEntityType.TRANSACTION) {
      result.transactions = await this.searchTransactions({ query, page, limit });
    }

    result.totalResults = result.members.total + result.loans.total + 
                         result.deposits.total + result.transactions.total;

    return result;
  }

  /** Reads and cleans paging values: page from 1, limit 1 to 100. */
  private paging(filters: SearchFiltersDto) {
    const page = Math.max(1, Math.floor(Number(filters.page)) || 1);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(filters.limit)) || 10));
    return { page, limit, skip: (page - 1) * limit };
  }

  /** ES-760: members are searched in member_master, where the real members live (the members table is old demo data). */
  async searchMembers(filters: SearchFiltersDto): Promise<SearchResult<any>> {
    const { page, limit, skip } = this.paging(filters);
    const where: string[] = [];
    const args: any[] = [];
    const q = (filters.query ?? '').trim();
    if (q) {
      args.push(likeTerm(q));
      where.push(`(mbno::text ILIKE $${args.length} OR TRIM(COALESCE(f_name,'') || ' ' || COALESCE(m_name,'') || ' ' || COALESCE(l_name,'')) ILIKE $${args.length} OR phoneno ILIKE $${args.length} OR email ILIKE $${args.length})`);
    }
    const mn = (filters.memberNumber ?? '').trim();
    if (mn) { args.push(likeTerm(mn)); where.push(`mbno::text ILIKE $${args.length}`); }
    if (filters.memberIds?.length) { args.push(filters.memberIds.filter((n) => Number.isFinite(Number(n)))); where.push(`mbno = ANY($${args.length}::numeric[])`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const m = this.memberRepository.manager;
    const total = Number((await m.query(`SELECT COUNT(*)::int AS n FROM member_master ${w}`, args))[0].n);
    const data = await m.query(
      `SELECT mbno AS "memberNumber", TRIM(COALESCE(f_name,'') || ' ' || COALESCE(m_name,'') || ' ' || COALESCE(l_name,'')) AS name,
              phoneno AS "phoneNumber", email, officeno AS "officeNo"
         FROM member_master ${w} ORDER BY mbno LIMIT ${limit} OFFSET ${skip}`, args);
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  /** ES-760: loans are searched in loan_master, where the real loans live (the loan_accounts table is old demo data). */
  async searchLoans(filters: SearchFiltersDto): Promise<SearchResult<any>> {
    const { page, limit, skip } = this.paging(filters);
    const where: string[] = ['lm.loancaseno IS NOT NULL'];
    const args: any[] = [];
    const q = (filters.query ?? '').trim();
    if (q) {
      args.push(likeTerm(q));
      where.push(`(lm.loancaseno::text ILIKE $${args.length} OR lm.mbno::text ILIKE $${args.length} OR TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) ILIKE $${args.length})`);
    }
    const an = (filters.accountNumber ?? '').trim();
    if (an) { args.push(likeTerm(an)); where.push(`lm.loancaseno::text ILIKE $${args.length}`); }
    const mn = (filters.memberNumber ?? '').trim();
    if (mn) { args.push(likeTerm(mn)); where.push(`lm.mbno::text ILIKE $${args.length}`); }
    if (filters.loanType) { args.push(filters.loanType); where.push(`lm.loantype = $${args.length}`); }
    if (filters.amountFrom !== undefined) { args.push(filters.amountFrom); where.push(`lm.loan_amt >= $${args.length}`); }
    if (filters.amountTo !== undefined) { args.push(filters.amountTo); where.push(`lm.loan_amt <= $${args.length}`); }
    const w = `WHERE ${where.join(' AND ')}`;
    const from = `FROM loan_master lm LEFT JOIN member_master m ON m.mbno = lm.mbno`;
    const mgr = this.loanRepository.manager;
    const total = Number((await mgr.query(`SELECT COUNT(*)::int AS n ${from} ${w}`, args))[0].n);
    const data = await mgr.query(
      `SELECT lm.loancaseno AS "accountNumber", lm.mbno AS "memberNumber", TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) AS "memberName",
              lm.loantype AS "loanType", lm.loan_amt AS amount, lm.payment_date AS "paymentDate"
         ${from} ${w} ORDER BY lm.loancaseno LIMIT ${limit} OFFSET ${skip}`, args);
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  /** ES-922: deposits are searched in fdmaster (fdrdflag R = RD, F = FD), where the real accounts live; fixed_deposits is empty demo data. */
  async searchDeposits(filters: SearchFiltersDto): Promise<SearchResult<any>> {
    const { page, limit, skip } = this.paging(filters);
    const where: string[] = [];
    const args: any[] = [];
    const q = (filters.query ?? '').trim();
    if (q) {
      args.push(likeTerm(q));
      where.push(`(f.account_number::text ILIKE $${args.length} OR f.mbno::text ILIKE $${args.length} OR TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) ILIKE $${args.length})`);
    }
    const acc = (filters.accountNumber ?? '').trim();
    if (acc) { args.push(likeTerm(acc)); where.push(`f.account_number::text ILIKE $${args.length}`); }
    const mn = (filters.memberNumber ?? '').trim();
    if (mn) { args.push(likeTerm(mn)); where.push(`f.mbno::text ILIKE $${args.length}`); }
    if (filters.status) { args.push(String(filters.status)); where.push(`f.status = $${args.length}`); }
    if (filters.amountFrom !== undefined) { args.push(Number(filters.amountFrom)); where.push(`CAST(f.fdamount AS numeric) >= $${args.length}`); }
    if (filters.amountTo !== undefined) { args.push(Number(filters.amountTo)); where.push(`CAST(f.fdamount AS numeric) <= $${args.length}`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const mgr = this.memberRepository.manager;
    const from = `FROM fdmaster f LEFT JOIN member_master m ON m.mbno = f.mbno ${w}`;
    const total = Number((await mgr.query(`SELECT COUNT(*)::int AS n ${from}`, args))[0].n);
    const data = await mgr.query(
      `SELECT f.account_number AS "accountNumber", f.mbno AS "memberNumber",
              TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.m_name,'') || ' ' || COALESCE(m.l_name,'')) AS "memberName",
              CASE WHEN f.fdrdflag = 'R' THEN 'RD' ELSE 'FD' END AS "depositType",
              CAST(f.fdamount AS numeric) AS "principalAmount", f.depdate AS "depositDate", f.matdate AS "maturityDate",
              f.status AS status ${from} ORDER BY f.account_number LIMIT ${limit} OFFSET ${skip}`, args);
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  /** ES-760: transactions are searched in the ledger, where every real posting lives (the transactions table is old demo data). */
  async searchTransactions(filters: SearchFiltersDto): Promise<SearchResult<any>> {
    const { page, limit, skip } = this.paging(filters);
    const where: string[] = [];
    const args: any[] = [];
    const q = (filters.query ?? '').trim();
    if (q) {
      // A number is a member number or a voucher number, matched exactly so the indexes are used (trans_no has no index);
      // text is looked up in the voucher number and narration
      if (/^[0-9]{1,15}$/.test(q)) {
        args.push(q);
        where.push(`(mbno = $${args.length}::numeric OR receipt_vchr_no = $${args.length}::text)`);
      } else {
        args.push(likeTerm(q));
        where.push(`(receipt_vchr_no ILIKE $${args.length} OR narration ILIKE $${args.length})`);
      }
    }
    const mn = (filters.memberNumber ?? '').trim();
    if (mn) {
      if (!/^[0-9]{1,15}$/.test(mn)) throw new BadRequestException('memberNumber must be a number');
      args.push(mn); where.push(`mbno = $${args.length}::numeric`);
    }
    if (filters.memberIds?.length) { args.push(filters.memberIds.filter((n) => Number.isFinite(Number(n)))); where.push(`mbno = ANY($${args.length}::numeric[])`); }
    if (filters.amountFrom !== undefined) { args.push(filters.amountFrom); where.push(`trans_amt >= $${args.length}`); }
    if (filters.amountTo !== undefined) { args.push(filters.amountTo); where.push(`trans_amt <= $${args.length}`); }
    if (filters.dateFrom) { args.push(filters.dateFrom); where.push(`trans_date >= $${args.length}::date`); }
    if (filters.dateTo) { args.push(filters.dateTo); where.push(`trans_date < ($${args.length}::date + 1)`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const mgr = this.transactionRepository.manager;
    const total = Number((await mgr.query(`SELECT COUNT(*)::int AS n FROM ledger ${w}`, args))[0].n);
    const data = await mgr.query(
      `SELECT trans_no AS "transactionNumber", trans_date AS "transactionDate", trans_type AS "transType", code AS "headCode", mbno AS "memberNumber",
              acc_no AS "accountNumber", trans_amt AS amount, receipt_vchr_no AS "voucherNumber", modeofpay AS "modeOfPay", narration AS description
         FROM ledger ${w} ORDER BY trans_date DESC, ledgerid DESC LIMIT ${limit} OFFSET ${skip}`, args);
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  private applyMemberFilters(queryBuilder: SelectQueryBuilder<Member>, filters: SearchFiltersDto): void {
    if (filters.query) {
      queryBuilder.andWhere(
        '(member.firstName ILIKE :query OR member.lastName ILIKE :query OR member.memberNumber ILIKE :query OR member.phoneNumber ILIKE :query OR member.email ILIKE :query)',
        { query: `%${filters.query}%` }
      );
    }

    if (filters.memberNumber) {
      queryBuilder.andWhere('member.memberNumber ILIKE :memberNumber', {
        memberNumber: `%${filters.memberNumber}%`,
      });
    }

    if (filters.status) {
      queryBuilder.andWhere('member.status = :status', { status: filters.status });
    }

    if (filters.dateFrom && filters.dateTo) {
      queryBuilder.andWhere('member.createdAt BETWEEN :dateFrom AND :dateTo', {
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
      });
    }

    if (filters.memberIds && filters.memberIds.length > 0) {
      queryBuilder.andWhere('member.id IN (:...memberIds)', { memberIds: filters.memberIds });
    }
  }

  private applyLoanFilters(queryBuilder: SelectQueryBuilder<LoanAccount>, filters: SearchFiltersDto): void {
    if (filters.query) {
      queryBuilder.andWhere(
        '(loan.accountNumber ILIKE :query OR member.firstName ILIKE :query OR member.lastName ILIKE :query OR member.memberNumber ILIKE :query)',
        { query: `%${filters.query}%` }
      );
    }

    if (filters.accountNumber) {
      queryBuilder.andWhere('loan.accountNumber ILIKE :accountNumber', {
        accountNumber: `%${filters.accountNumber}%`,
      });
    }

    if (filters.memberNumber) {
      queryBuilder.andWhere('member.memberNumber ILIKE :memberNumber', {
        memberNumber: `%${filters.memberNumber}%`,
      });
    }

    if (filters.status) {
      queryBuilder.andWhere('loan.status = :status', { status: filters.status });
    }

    if (filters.loanType) {
      queryBuilder.andWhere('loan.loanType = :loanType', { loanType: filters.loanType });
    }

    if (filters.amountFrom !== undefined) {
      queryBuilder.andWhere('loan.principalAmount >= :amountFrom', { amountFrom: filters.amountFrom });
    }

    if (filters.amountTo !== undefined) {
      queryBuilder.andWhere('loan.principalAmount <= :amountTo', { amountTo: filters.amountTo });
    }

    if (filters.dateFrom && filters.dateTo) {
      queryBuilder.andWhere('loan.disbursementDate BETWEEN :dateFrom AND :dateTo', {
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
      });
    }

    if (filters.memberIds && filters.memberIds.length > 0) {
      queryBuilder.andWhere('loan.memberId IN (:...memberIds)', { memberIds: filters.memberIds });
    }
  }

  private applyDepositFilters(queryBuilder: SelectQueryBuilder<FixedDeposit>, filters: SearchFiltersDto): void {
    if (filters.query) {
      queryBuilder.andWhere(
        '(deposit.accountNumber ILIKE :query OR member.firstName ILIKE :query OR member.lastName ILIKE :query OR member.memberNumber ILIKE :query)',
        { query: `%${filters.query}%` }
      );
    }

    if (filters.accountNumber) {
      queryBuilder.andWhere('deposit.accountNumber ILIKE :accountNumber', {
        accountNumber: `%${filters.accountNumber}%`,
      });
    }

    if (filters.memberNumber) {
      queryBuilder.andWhere('member.memberNumber ILIKE :memberNumber', {
        memberNumber: `%${filters.memberNumber}%`,
      });
    }

    if (filters.status) {
      queryBuilder.andWhere('deposit.status = :status', { status: filters.status });
    }

    if (filters.amountFrom !== undefined) {
      queryBuilder.andWhere('deposit.principalAmount >= :amountFrom', { amountFrom: filters.amountFrom });
    }

    if (filters.amountTo !== undefined) {
      queryBuilder.andWhere('deposit.principalAmount <= :amountTo', { amountTo: filters.amountTo });
    }

    if (filters.dateFrom && filters.dateTo) {
      queryBuilder.andWhere('deposit.depositDate BETWEEN :dateFrom AND :dateTo', {
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
      });
    }

    if (filters.memberIds && filters.memberIds.length > 0) {
      queryBuilder.andWhere('deposit.memberId IN (:...memberIds)', { memberIds: filters.memberIds });
    }
  }

  private applyTransactionFilters(queryBuilder: SelectQueryBuilder<Transaction>, filters: SearchFiltersDto): void {
    if (filters.query) {
      queryBuilder.andWhere(
        '(transaction.transactionNumber ILIKE :query OR transaction.description ILIKE :query OR transaction.voucherNumber ILIKE :query OR member.firstName ILIKE :query OR member.lastName ILIKE :query)',
        { query: `%${filters.query}%` }
      );
    }

    if (filters.memberNumber) {
      queryBuilder.andWhere('member.memberNumber ILIKE :memberNumber', {
        memberNumber: `%${filters.memberNumber}%`,
      });
    }

    if (filters.status) {
      queryBuilder.andWhere('transaction.status = :status', { status: filters.status });
    }

    if (filters.amountFrom !== undefined) {
      queryBuilder.andWhere('transaction.amount >= :amountFrom', { amountFrom: filters.amountFrom });
    }

    if (filters.amountTo !== undefined) {
      queryBuilder.andWhere('transaction.amount <= :amountTo', { amountTo: filters.amountTo });
    }

    if (filters.dateFrom && filters.dateTo) {
      queryBuilder.andWhere('transaction.transactionDate BETWEEN :dateFrom AND :dateTo', {
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
      });
    }

    if (filters.memberIds && filters.memberIds.length > 0) {
      queryBuilder.andWhere('transaction.memberId IN (:...memberIds)', { memberIds: filters.memberIds });
    }
  }}
