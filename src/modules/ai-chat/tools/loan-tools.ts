import { Injectable, OnModuleInit } from '@nestjs/common';
import { LoanQueryService } from '../../loan/services-v2/loan-query.service';
import { LoanPositionService } from '../../loan/services-v2/loan-position.service';
import { LoanRepaymentService } from '../../loan/services-v2/loan-repayment.service';
import { LoanReportsService } from '../../report/services-v2/loan-reports.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

/** The same windows that may read loans (LOAN_READ_RIGHTS of LoanV2Controller), so Kova shows nobody more than the screens do. */
const LOAN_READ = ['LOAN_APP', 'CHANGE_LOAN_SURETY', 'LOAN_REPAYMENT', 'LOAN_PAYMENT', 'LOAN_EARLY_CLOSURE', 'EMI_CHART', 'LOAN_ENTRY', 'MEMBER_LOAN_DETAIL', 'MEMBER_LOAN_LEDGER', 'LOAN_ACCOUNT_STATEMENT', 'NEW_LOAN_DISBURSED', 'MEMBER_BALANCE', 'PASS_TRANSACTIONS', 'RECEIPT_PAYMENT', 'MEMBER_COMPLETE_DETAIL', 'DAY_END', 'FIND'];

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
const MEMBER_NO = '^\\d{4,12}$';
const CASE_NO = '^\\d{1,12}$';

/**
 * Kova AI wave-1 loan tools (ES-1183). All wrap existing GET read services.
 *  - member_loans   -> LoanQueryService.getMemberLoansFromMaster (the loans of one member, balance, EMI, rate)
 *  - loan_position  -> LoanPositionService.getPosition (ledger vs loan record, schedule, closure, notices; nothing stored)
 *  - loan_dues      -> LoanRepaymentService.getDueStatus (unpaid instalments, oldest first, with penalty)
 *  - defaulter_list -> LoanReportsService.getDefaulterList (read report the app serves by POST; owner decision 2026-12-19)
 */
@Injectable()
export class KovaLoanTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly loans: LoanQueryService,
    private readonly position: LoanPositionService,
    private readonly repayment: LoanRepaymentService,
    private readonly reports: LoanReportsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.memberLoans());
    this.registry.register(this.loanPosition());
    this.registry.register(this.loanDues());
    this.registry.register(this.defaulterList());
  }

  memberLoans(): KovaTool {
    return {
      name: 'member_loans',
      group: 'loans',
      description: 'List the loans of ONE member (case number, type, amount, balance, EMI, rate, instalments).',
      parameters: {
        memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true },
      },
      required: ['memberNumber'],
      requiredActions: LOAN_READ,
      readOnly: true,
      source: { service: 'LoanQueryService', method: 'getMemberLoansFromMaster', http: 'GET' },
      run: async (args) => {
        const rows: any[] = await this.loans.getMemberLoansFromMaster(String(args.memberNumber));
        return {
          title: `Loans of member ${args.memberNumber}`,
          summary: `${rows.length} loan(s), total balance ${money(rows.reduce((t, r) => t + (Number(r.balance) || 0), 0))}`,
          columns: [
            { key: 'caseNo', label: 'Case no' },
            { key: 'type', label: 'Type' },
            { key: 'loanDate', label: 'Loan date' },
            { key: 'amount', label: 'Loan amount' },
            { key: 'balance', label: 'Balance' },
            { key: 'emi', label: 'EMI' },
            { key: 'instalments', label: 'Instalments' },
            { key: 'rate', label: 'Rate %' },
            { key: 'note', label: 'Note' },
          ],
          rows: rows.map((r) => ({
            caseNo: r.loancaseno,
            type: r.loantype,
            loanDate: r.loan_date ?? '',
            amount: money(r.loan_amt),
            balance: money(r.balance),
            emi: money(r.instal_amt),
            instalments: r.no_of_instal ?? '',
            rate: r.rate ?? '',
            note: r.consolidatedIntoLoancaseno ? `Merged into case ${r.consolidatedIntoLoancaseno}` : r.ledgerShowsRepaid ? 'Ledger shows this loan as repaid' : '',
          })),
        };
      },
    };
  }

  loanDues(): KovaTool {
    return {
      name: 'loan_dues',
      group: 'loans',
      description: 'What is due, pending or overdue on ONE loan (needs member number and loan case number): each unpaid instalment with principal, interest and penalty, and the total due now.',
      parameters: {
        memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true },
        caseNumber: { type: 'string', description: 'the loan case number (digits only)', pattern: CASE_NO, fromUserText: true },
      },
      required: ['memberNumber', 'caseNumber'],
      requiredActions: LOAN_READ,
      readOnly: true,
      source: { service: 'LoanRepaymentService', method: 'getDueStatus', http: 'GET' },
      run: async (args) => {
        const d: any = await this.repayment.getDueStatus(String(args.caseNumber), undefined, { mbno: String(args.memberNumber) });
        const list: any[] = Array.isArray(d?.unpaidInstallments) ? d.unpaidInstallments : [];
        return {
          title: `Dues of member ${args.memberNumber}, loan case ${args.caseNumber}`,
          summary: list.length
            ? `${list.length} unpaid instalment(s), total due ${money(d.totalDue)} (principal ${money(d.totalPrincipalDue)}, interest ${money(d.totalInterestDue)}, penalty ${money(d.totalPenalDue)})`
            : 'Nothing is due on this loan.',
          columns: [
            { key: 'no', label: 'Instalment' },
            { key: 'dueDate', label: 'Due date' },
            { key: 'principal', label: 'Principal due' },
            { key: 'interest', label: 'Interest due' },
            { key: 'penal', label: 'Penalty due' },
            { key: 'months', label: 'Months overdue' },
          ],
          rows: list.map((i) => ({ no: i.installmentNo, dueDate: i.dueDate, principal: money(i.principalDue), interest: money(i.interestDue), penal: money(i.penalDue), months: i.monthsOverdue ?? '' })),
        };
      },
    };
  }

  defaulterList(): KovaTool {
    return {
      name: 'defaulter_list',
      group: 'loans',
      description: 'List members whose loans are overdue (defaulters): member, loan, balance, months overdue, penalty due. Can be limited to loans with at least a minimum balance or to one loan type.',
      parameters: {
        minBalance: { type: 'integer', description: 'only loans with a balance above this amount in whole rupees (optional)', minimum: 0, fromUserText: true },
        loanType: { type: 'string', description: 'loan type code, for example RLN or ELN (optional)', pattern: '^[A-Za-z]{2,6}$', fromUserText: true },
      },
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'LoanReportsService', method: 'getDefaulterList', http: 'POST_READ' },
      run: async (args) => {
        const out: any = await this.reports.getDefaulterList({
          ...(args.minBalance !== undefined ? { minBalance: Number(args.minBalance) } : {}),
          ...(args.loanType ? { loanType: String(args.loanType).toUpperCase() } : {}),
        });
        const list: any[] = Array.isArray(out?.data) ? out.data : [];
        const skipped = Number(out?.metadata?.unresolvedLoans) || 0;
        return {
          title: 'Defaulters',
          summary: `${out?.metadata?.totalCount ?? list.length} overdue loan(s)${skipped ? `; ${skipped} loan(s) sharing a case number were not checked` : ''}`,
          columns: [
            { key: 'memberNo', label: 'Member no' }, { key: 'name', label: 'Name' }, { key: 'office', label: 'Office' },
            { key: 'type', label: 'Type' }, { key: 'caseNo', label: 'Case no' }, { key: 'balance', label: 'Balance' },
            { key: 'months', label: 'Months overdue' }, { key: 'unpaid', label: 'Unpaid instalments' }, { key: 'penal', label: 'Penalty due' },
            { key: 'last', label: 'Last payment' },
          ],
          rows: list.map((d) => ({
            memberNo: d.memberNo, name: d.memberName, office: d.officeName ?? '', type: d.loanType, caseNo: d.loanCaseNo,
            balance: money(d.balance), months: d.monthsOverdue, unpaid: d.unpaidInstallments, penal: money(d.penalDue), last: d.lastPaymentDate ?? '',
          })),
        };
      },
    };
  }

  loanPosition(): KovaTool {
    return {
      name: 'loan_position',
      group: 'loans',
      description: 'Position of ONE loan (needs member number and loan case number): is the loan ahead of or behind schedule, balance in ledger versus loan record, projected finish date, notices.',
      parameters: {
        memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true },
        caseNumber: { type: 'string', description: 'the loan case number (digits only)', pattern: CASE_NO, fromUserText: true },
      },
      required: ['memberNumber', 'caseNumber'],
      requiredActions: LOAN_READ,
      readOnly: true,
      source: { service: 'LoanPositionService', method: 'getPosition', http: 'GET' },
      run: async (args) => {
        const p: any = await this.position.getPosition(String(args.memberNumber), String(args.caseNumber));
        const rows: Array<Record<string, unknown>> = [
          { item: 'As on', value: p.asOf },
          { item: 'Loan type', value: p.loan?.loantype },
          { item: 'Loan amount', value: money(p.loan?.loanAmount) },
          { item: 'Instalments', value: p.loan?.noOfInstalments },
          { item: 'Monthly principal', value: money(p.loan?.monthlyPrincipal) },
          { item: 'Monthly interest', value: money(p.loan?.monthlyInterest) },
          { item: 'Annual rate %', value: p.loan?.annualRate },
          { item: 'Balance in ledger', value: money(p.ledger?.balance) },
          { item: 'Balance in loan record', value: money(p.record?.balance) },
          { item: 'Ledger minus record', value: money(p.difference?.ledgerMinusRecord) },
          { item: 'Instalments due so far', value: p.schedule?.instalmentsDueSoFar },
          { item: 'Ahead (+) / behind (-)', value: money(p.schedule?.aheadOrBehind) },
          { item: 'Projected finish', value: p.schedule?.projectedFinish ?? '' },
        ];
        for (const n of Array.isArray(p.notices) ? p.notices : []) rows.push({ item: 'Notice', value: String(n?.message ?? n?.code ?? n) });
        return {
          title: `Loan position of member ${args.memberNumber}, case ${args.caseNumber}`,
          summary: `Ledger ${money(p.ledger?.balance)}, loan record ${money(p.record?.balance)}`,
          columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }],
          rows,
        };
      },
    };
  }
}
