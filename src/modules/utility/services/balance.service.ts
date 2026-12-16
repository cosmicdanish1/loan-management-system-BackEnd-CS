import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { parseBusinessDate } from '../../shared/utils/date-utils';
import {
  MemberBalanceInquiryDto,
  AccountStatementDto,
  MemberBalance,
  AccountBalance,
  AccountStatement,
  AccountStatementTransaction,
  AccountStatementHead
} from '../dto/balance.dto';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Balance inquiries and statements read the tables the society actually works in (ES-427):
 * member_master (members), member_balances (shares / deposits), loan_master (loans) and ledger (postings).
 * The old version read the empty ORM tables (members, loan_accounts, transactions) and answered
 * "Member not found" or zero for every real member.
 */
@Injectable()
export class BalanceService {
  constructor(private readonly dataSource: DataSource) {}

  private async findMember(memberId: number) {
    const rows = await this.dataSource.query(
      `SELECT m.mbno::text AS mbno,
              TRIM(CONCAT(m.f_name, ' ', COALESCE(m.l_name, ''))) AS name,
              COALESCE(b.shares, 0) AS shares,
              COALESCE(b.compulsory_deposit, 0) AS compulsory_deposit,
              COALESCE(b.rd_amt, 0) AS rd_amt
         FROM member_master m
         LEFT JOIN member_balances b ON b.mbno = m.mbno
        WHERE m.mbno = $1::numeric
        LIMIT 1`,
      [String(memberId)],
    );
    if (rows.length === 0) throw new NotFoundException(`Member ${memberId} was not found`);
    return rows[0];
  }

  async getMemberBalance(inquiryDto: MemberBalanceInquiryDto): Promise<MemberBalance> {
    const { memberId, asOfDate } = inquiryDto;
    const cutoffDate = asOfDate ? parseBusinessDate(asOfDate, 'As-of date', 0) : new Date();

    const member = await this.findMember(memberId);

    const shareBalance = round2(Number(member.shares) || 0);
    // RD and CD are one deposit (head L1004): the CD balance is the whole of it. rd_amt is the MONTHLY amount, not a balance.
    const totalDepositBalance = round2(Number(member.compulsory_deposit) || 0);

    // mbno is numeric in loan_master and ledger: compare it as a number so idx_loan_master_mbno / idx_ledger_mbno_date
    // are used (a ::text cast on the column forced a scan of the whole 1.6M-row ledger). The two lookups are independent.
    const [loan, last] = await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM(balance), 0) AS total
           FROM loan_master
          WHERE mbno = $1::numeric AND balance > 0`,
        [member.mbno],
      ),
      this.dataSource.query(
        `SELECT MAX(trans_date) AS last_date FROM ledger WHERE mbno = $1::numeric AND trans_date <= $2`,
        [member.mbno, cutoffDate],
      ),
    ]);
    const totalLoanBalance = round2(Number(loan[0]?.total) || 0);

    return {
      memberId: Number(member.mbno),
      memberNumber: member.mbno,
      memberName: member.name,
      shareBalance,
      totalLoanBalance,
      totalDepositBalance,
      netBalance: round2(shareBalance + totalDepositBalance - totalLoanBalance),
      lastTransactionDate: last[0]?.last_date || null,
      asOfDate: cutoffDate,
    };
  }

  /**
   * A single loan by case number. Case numbers are shared between members in the migrated data (ES-391), so a
   * case number that belongs to more than one loan is refused instead of returning somebody else's loan.
   */
  async getAccountBalance(accountType: string, accountId: number): Promise<AccountBalance> {
    if (String(accountType).toLowerCase() !== 'loan') {
      throw new BadRequestException(`Account type '${String(accountType).slice(0, 20)}' is not supported. Use 'loan'.`);
    }
    const rows = await this.dataSource.query(
      `SELECT loancaseno::text AS loancaseno, mbno::text AS mbno, CAST(balance AS numeric) AS balance, payment_date
         FROM loan_master WHERE loancaseno::text = $1`,
      [String(accountId)],
    );
    if (rows.length === 0) throw new NotFoundException(`Loan account ${accountId} was not found`);
    if (rows.length > 1) {
      throw new BadRequestException(
        `Loan case number ${accountId} is used by ${rows.length} members. Open the loan from the member's own account list instead.`,
      );
    }
    const loan = rows[0];
    const balance = round2(Number(loan.balance) || 0);
    const last = await this.dataSource.query(
      `SELECT MAX(trans_date) AS last_date FROM ledger WHERE mbno::text = $1 AND acc_no = $2 AND acc_type IN ('RLN','ALN','ELN')`,
      [loan.mbno, Number(loan.loancaseno)],
    );
    return {
      accountId: Number(loan.loancaseno),
      accountNumber: loan.loancaseno,
      accountType: 'loan',
      currentBalance: balance,
      availableBalance: balance,
      lastTransactionDate: last[0]?.last_date || loan.payment_date || null,
      status: balance > 0 ? 'ACTIVE' : 'CLOSED',
    };
  }

  async generateAccountStatement(statementDto: AccountStatementDto): Promise<AccountStatement> {
    const { memberId, accountType, accountId } = statementDto;
    const from = parseBusinessDate(statementDto.fromDate, 'From date', 0);
    const to = parseBusinessDate(statementDto.toDate, 'To date', 0);
    if (from.getTime() > to.getTime()) throw new BadRequestException('From date cannot be after To date.');

    const member = await this.findMember(memberId);

    const filters: string[] = ['mbno::text = $1'];
    const params: any[] = [member.mbno];
    let account: { id: number; accountNumber: string } | null = null;
    if (accountType && accountId) {
      if (String(accountType).toLowerCase() !== 'loan') {
        throw new BadRequestException(`Account type '${String(accountType).slice(0, 20)}' is not supported. Use 'loan'.`);
      }
      const loan = await this.dataSource.query(
        `SELECT loancaseno::text AS loancaseno FROM loan_master WHERE loancaseno::text = $1 AND mbno::text = $2 LIMIT 1`,
        [String(accountId), member.mbno],
      );
      if (loan.length === 0) throw new NotFoundException(`Loan account ${accountId} was not found for member ${member.mbno}`);
      account = { id: Number(loan[0].loancaseno), accountNumber: loan[0].loancaseno };
      params.push(account.id);
      filters.push(`acc_no = $${params.length}`, `acc_type IN ('RLN','ALN','ELN')`);
    }
    const where = filters.join(' AND ');

    const opening = await this.dataSource.query(
      `SELECT COALESCE(SUM(CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END), 0) AS balance
         FROM ledger WHERE ${where} AND trans_date < $${params.length + 1}`,
      [...params, from],
    );
    const openingBalance = round2(Number(opening[0]?.balance) || 0);

    // the "to" day is included in full
    const toEnd = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
    const rows = await this.dataSource.query(
      `SELECT trans_no::text AS trans_no, code, trans_date, trans_type, trans_amt, receipt_vchr_no, narration
         FROM ledger WHERE ${where} AND trans_date >= $${params.length + 1} AND trans_date < $${params.length + 2}
        ORDER BY trans_date ASC, trans_no ASC, ledgerid ASC`,
      [...params, from, toEnd],
    );

    // ES-921: without an account the lines belong to different heads (share, CD, loans, cash legs). One running balance across
    // them means nothing, so each head gets its own opening, running balance and totals.
    let heads: AccountStatementHead[] | undefined;
    const perRowBalance: number[] = [];
    if (!account) {
      const openings = await this.dataSource.query(
        `SELECT code, COALESCE(SUM(CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END), 0) AS balance
           FROM ledger WHERE ${where} AND trans_date < $${params.length + 1} GROUP BY code`,
        [...params, from],
      );
      const names = await this.dataSource.query(`SELECT code, head_name FROM headmaster`).catch(() => []);
      const nameOf = new Map<string, string>((names as any[]).map((n) => [String(n.code), String(n.head_name ?? '')]));
      const byHead = new Map<string, AccountStatementHead>();
      const ensure = (code: string): AccountStatementHead => {
        let h = byHead.get(code);
        if (!h) {
          const op = round2(Number((openings as any[]).find((o) => String(o.code) === code)?.balance) || 0);
          h = { headCode: code, headName: nameOf.get(code) || code, openingBalance: op, closingBalance: op, totalDebits: 0, totalCredits: 0, transactions: [] };
          byHead.set(code, h);
        }
        return h;
      };
      for (const o of openings as any[]) ensure(String(o.code));
      for (const r of rows as any[]) {
        const h = ensure(String(r.code ?? ''));
        const amount = Number(r.trans_amt) || 0;
        const isCredit = r.trans_type === 'CR' || r.trans_type === 'R';
        const debitAmount = isCredit ? 0 : amount;
        const creditAmount = isCredit ? amount : 0;
        h.closingBalance = round2(h.closingBalance + creditAmount - debitAmount);
        h.totalDebits = round2(h.totalDebits + debitAmount);
        h.totalCredits = round2(h.totalCredits + creditAmount);
        perRowBalance.push(h.closingBalance);
        h.transactions.push({
          date: r.trans_date, transactionNumber: r.trans_no, description: r.narration || '', debitAmount, creditAmount,
          balance: h.closingBalance, voucherNumber: r.receipt_vchr_no || undefined, headCode: r.code || undefined,
        });
      }
      heads = [...byHead.values()].sort((a, b) => a.headCode.localeCompare(b.headCode));
    }

    let running = openingBalance;
    let totalDebits = 0;
    let totalCredits = 0;
    const transactions: AccountStatementTransaction[] = rows.map((r: any, idx: number) => {
      const amount = Number(r.trans_amt) || 0;
      const isCredit = r.trans_type === 'CR' || r.trans_type === 'R';
      const debitAmount = isCredit ? 0 : amount;
      const creditAmount = isCredit ? amount : 0;
      running = round2(running + creditAmount - debitAmount);
      totalDebits += debitAmount;
      totalCredits += creditAmount;
      // in an all-accounts statement the balance of a line is its own head's running balance
      return {
        date: r.trans_date,
        transactionNumber: r.trans_no,
        description: r.narration || '',
        debitAmount,
        creditAmount,
        balance: heads ? perRowBalance[idx] : running,
        voucherNumber: r.receipt_vchr_no || undefined,
        headCode: r.code || undefined,
      };
    });

    return {
      member: { id: Number(member.mbno), memberNumber: member.mbno, name: member.name },
      account: {
        id: account?.id || 0,
        accountNumber: account?.accountNumber || 'ALL_ACCOUNTS',
        accountType: accountType || 'all',
        // all-accounts: there is no single balance; the figures are per head in `heads`
        openingBalance: account ? openingBalance : 0,
        closingBalance: account ? running : 0,
      },
      period: { fromDate: from, toDate: to },
      transactions,
      summary: {
        totalDebits: round2(totalDebits),
        totalCredits: round2(totalCredits),
        transactionCount: transactions.length,
      },
      ...(heads ? { heads } : {}),
    };
  }

  async getMemberAccountBalances(memberId: number): Promise<{
    shareBalance: number;
    loanAccounts: AccountBalance[];
    depositAccounts: AccountBalance[];
    totalLoanBalance: number;
    totalDepositBalance: number;
    netWorth: number;
  }> {
    const member = await this.findMember(memberId);
    const shareBalance = round2(Number(member.shares) || 0);

    const loans = await this.dataSource.query(
      `SELECT loancaseno::text AS loancaseno, loantype, CAST(balance AS numeric) AS balance, payment_date
         FROM loan_master
        WHERE mbno::text = $1 AND CAST(balance AS numeric) > 0
        ORDER BY payment_date, loancaseno`,
      [member.mbno],
    );
    const loanAccounts: AccountBalance[] = loans.map((l: any) => ({
      accountId: Number(l.loancaseno),
      accountNumber: l.loancaseno,
      accountType: 'loan',
      currentBalance: round2(Number(l.balance) || 0),
      availableBalance: round2(Number(l.balance) || 0),
      lastTransactionDate: l.payment_date || null,
      status: 'ACTIVE',
    }));
    const totalLoanBalance = round2(loanAccounts.reduce((s, a) => s + a.currentBalance, 0));

    const depositAccounts: AccountBalance[] = [];
    const cd = round2(Number(member.compulsory_deposit) || 0);
    // RD and CD are one deposit: one line, the CD balance. rd_amt is the monthly amount, never added to it.
    if (cd > 0) depositAccounts.push({ accountId: 0, accountNumber: 'CD', accountType: 'compulsory-deposit', currentBalance: cd, availableBalance: cd, lastTransactionDate: null as any, status: 'ACTIVE' });
    const totalDepositBalance = cd;

    return {
      shareBalance,
      loanAccounts,
      depositAccounts,
      totalLoanBalance,
      totalDepositBalance,
      netWorth: round2(shareBalance + totalDepositBalance - totalLoanBalance),
    };
  }

  async getRealtimeBalance(memberId: number): Promise<MemberBalance> {
    return this.getMemberBalance({ memberId });
  }
}
