import { Injectable, OnModuleInit } from '@nestjs/common';
import { MemberReportsService } from '../../report/services-v2/member-reports.service';
import { DepositReportsService } from '../../report/services-v2/deposit-reports.service';
import { CashBookReportsService } from '../../report/services-v2/cash-book-reports.service';
import { FinancialStatementsService } from '../../report/services-v2/financial-statements.service';
import { LoanReportsService } from '../../report/services-v2/loan-reports.service';
import { LoanQueryService } from '../../loan/services-v2/loan-query.service';
import { DemandReportService } from '../../transaction/services-v2/demand-report.service';
import { KnowledgeService } from '../knowledge.service';
import { AiChatService } from '../ai-chat.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool, KovaToolOutput } from './kova-tool.types';
import { inr } from './kova-shape';
import { KovaToolRegistry } from './kova-tool-registry.service';

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
const MEMBER_NO = '^\\d{4,12}$';
const DATE = '^\\d{4}-\\d{2}-\\d{2}$';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const day = (v: unknown): string => {
  if (!v) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v).slice(0, 10);
};

/** Never shown in a table, whatever the report returns. */
export const SECRET_KEY = /pass|token|secret|hash|otp|totp|salt|pin$/i;

const label = (key: string): string => key.replace(/([A-Z])/g, ' $1').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()).trim();

/** The first list of records found in a report result (the report services name it differently: rows, entries, transactions ...). */
export function firstList(result: any): any[] {
  if (Array.isArray(result)) return result;
  for (const k of ['rows', 'entries', 'transactions', 'data', 'items', 'accounts', 'loans', 'records', 'details']) {
    if (Array.isArray(result?.[k])) return result[k];
    if (Array.isArray(result?.data?.[k])) return result.data[k];
  }
  if (Array.isArray(result?.data)) return result.data;
  return [];
}

/** A table from plain records: one column per simple value, dates as YYYY-MM-DD, money rounded; nested values are left out. */
export function tableFrom(list: any[], title: string, summary?: string): KovaToolOutput {
  const sample = list.find((r) => r && typeof r === 'object') ?? {};
  const keys = Object.keys(sample).filter((k) => !SECRET_KEY.test(k) && !/^key$/i.test(k) && (sample[k] === null || typeof sample[k] !== 'object' || sample[k] instanceof Date)).slice(0, 10);
  return {
    title,
    summary: summary ?? `${list.length} row(s)`,
    columns: keys.map((k) => ({ key: k, label: label(k) })),
    rows: list.map((r) => Object.fromEntries(keys.map((k) => [k, r?.[k] instanceof Date ? day(r[k]) : typeof r?.[k] === 'number' ? money(r[k]) : r?.[k] ?? '']))),
  };
}

const memberParam = { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true } as const;
const dateParam = (what: string) => ({ type: 'string', description: `${what} as YYYY-MM-DD`, pattern: DATE, fromUserText: true }) as const;

/**
 * Kova AI statement, report, demand, help and admin tools (ES-1189, 1190, 1191, 1193, 1194, 1196, 1197). Every tool wraps an existing read
 * service and carries the same window right as its screen. Nothing writes. Where the screen reads by POST the tool is marked POST_READ.
 */
@Injectable()
export class KovaStatementTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly members: MemberReportsService,
    private readonly deposits: DepositReportsService,
    private readonly ledger: CashBookReportsService,
    private readonly statements: FinancialStatementsService,
    private readonly loans: LoanReportsService,
    private readonly loanQuery: LoanQueryService,
    private readonly demand: DemandReportService,
    private readonly knowledge: KnowledgeService,
    private readonly chat: AiChatService,
  ) {}

  onModuleInit(): void {
    for (const t of this.all()) this.registry.register(t);
  }

  all(): KovaTool[] {
    return [
      this.memberProfile(), this.savingStatement(), this.rdStatement(), this.generalLedger(), this.balanceSheet(), this.profitLoss(), this.profitLossCompare(),
      this.newLoans(), this.suretyRegister(), this.emiSchedule(), this.demandList(), this.explainRule(), this.aiUsageReport(),
    ];
  }

  memberProfile(): KovaTool {
    return {
      name: 'member_profile', group: 'members', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The profile of ONE member: name, office, designation, address, date of birth, retirement date, nominee and balances.',
      parameters: { memberNumber: memberParam }, required: ['memberNumber'],
      source: { service: 'MemberReportsService', method: 'getMemberProfile', http: 'GET' },
      run: async (a) => {
        const p: any = await this.members.getMemberProfile({ memberNo: String(a.memberNumber) });
        const n = p?.nominee ?? {};
        const rows = [
          ['Name', p.fullName], ['Office', p.officeName], ['Designation', p.designation], ['Address', p.address], ['Date of birth', day(p.dateOfBirth)],
          ['Date of retirement', day(p.dateOfRetirement)], ['PF number', p.pfNo], ['Basic pay', money(p.basicPay)],
          ['Nominee', [n.name, n.relation].filter(Boolean).join(' - ')], ['Nominee address', n.address],
          ...Object.entries(p.balances ?? {}).map(([k, v]) => [`Balance: ${label(k)}`, money(v)]),
        ].map(([item, value]) => ({ item, value: value ?? '' }));
        return { title: `Profile of member ${a.memberNumber}`, summary: String(p.fullName ?? ''), columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows };
      },
    };
  }

  savingStatement(): KovaTool {
    return {
      name: 'saving_statement', group: 'statements', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The statement of the savings (SB) account of ONE member: every dated deposit, withdrawal and the balance. Use only when the person says statement, passbook or transactions of savings.',
      parameters: { memberNumber: memberParam, fromDate: dateParam('the start day (optional)'), toDate: dateParam('the end day (optional)') }, required: ['memberNumber'],
      source: { service: 'DepositReportsService', method: 'getSavingStatement', http: 'POST_READ' },
      run: async (a) => {
        const r: any = await this.deposits.getSavingStatement({ memberNo: String(a.memberNumber), fromDate: a.fromDate as any, toDate: a.toDate as any });
        return tableFrom(firstList(r), `Savings statement of member ${a.memberNumber}`);
      },
    };
  }

  rdStatement(): KovaTool {
    return {
      name: 'rd_statement', group: 'statements', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The recurring deposit (RD) statement of ONE member: instalments paid and balance.',
      parameters: { memberNumber: memberParam, fromDate: dateParam('the start day (optional)'), toDate: dateParam('the end day (optional)') }, required: ['memberNumber'],
      source: { service: 'DepositReportsService', method: 'getRDStatement', http: 'POST_READ' },
      run: async (a) => {
        const r: any = await this.deposits.getRDStatement({ memberNo: String(a.memberNumber), fromDate: a.fromDate as any, toDate: a.toDate as any });
        return tableFrom(firstList(r), `RD statement of member ${a.memberNumber}`);
      },
    };
  }

  generalLedger(): KovaTool {
    return {
      name: 'general_ledger', group: 'statements', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The general ledger of ONE account HEAD (not a member) between two days: every posting with its debit and credit. Use only when an account head code such as L1004 is given.',
      parameters: {
        headCode: { type: 'string', description: 'the account head code, for example L1004', pattern: '^[A-Za-z]\\d{3,6}$', fromUserText: true },
        fromDate: dateParam('the start day'), toDate: dateParam('the end day'),
      },
      required: ['headCode'],
      source: { service: 'CashBookReportsService', method: 'getDetailLedger', http: 'POST_READ' },
      run: async (a) => {
        if (!a.fromDate || !a.toDate) throw new KovaNeedsInput(!a.fromDate ? 'fromDate' : 'toDate', 'For which period (from and to day, YYYY-MM-DD) do you want the ledger?');
        const r: any = await this.ledger.getDetailLedger({ head_code: String(a.headCode).toUpperCase(), from_date: String(a.fromDate), to_date: String(a.toDate), limit: 5000, offset: 0 } as any);
        return tableFrom(firstList(r), `General ledger of ${String(a.headCode).toUpperCase()}, ${a.fromDate} to ${a.toDate}`);
      },
    };
  }

  balanceSheet(): KovaTool {
    return {
      name: 'balance_sheet', group: 'reports', requiredActions: ['P_L_BALANCE_SHEET'], readOnly: true,
      description: 'The balance sheet of the society as on one day: every head with its closing balance, liabilities and assets.',
      parameters: { asOnDate: dateParam('the day (optional, default today)') }, required: [],
      source: { service: 'FinancialStatementsService', method: 'getBalanceSheet', http: 'GET' },
      run: async (a) => {
        const r: any = await this.statements.getBalanceSheet(a.asOnDate ? String(a.asOnDate) : undefined, false, false);
        const d = r?.data ?? r;
        const title = `Balance sheet as on ${a.asOnDate ?? 'today'}`;
        // the report returns the two sides as separate lists (liabilities, assets) and the totals as numbers
        if (Array.isArray(d?.liabilities) || Array.isArray(d?.assets)) {
          const side = (name: string, list: any[]) => (list ?? []).map((x: any) => ({
            side: name, code: x.headCode, head: x.headName, opening: money(x.openingBalance), debit: money(x.debit), credit: money(x.credit), closing: money(x.closingBalance),
          }));
          const t = d?.totals ?? {};
          const diff = money(t.difference);
          return {
            title,
            summary: `Total liabilities ${inr(t.totalLiabilities)}, total assets ${inr(t.totalAssets)}${diff ? `. The two sides differ by ${inr(Math.abs(diff))} (assets ${diff > 0 ? 'higher' : 'lower'})` : '. The two sides agree'}`,
            cards: [
              { label: 'Total liabilities', value: inr(t.totalLiabilities) },
              { label: 'Total assets', value: inr(t.totalAssets) },
              { label: 'Difference', value: inr(Math.abs(diff)), tone: diff ? 'bad' : 'good', note: diff ? (diff > 0 ? 'assets are higher' : 'assets are lower') : 'the two sides agree' },
            ],
            chart: { kind: 'bar', title: 'Liabilities and assets', points: [{ label: 'Liabilities', value: money(t.totalLiabilities) }, { label: 'Assets', value: money(t.totalAssets) }] },
            columns: [{ key: 'side', label: 'Side' }, { key: 'code', label: 'Code' }, { key: 'head', label: 'Head' }, { key: 'opening', label: 'Opening' }, { key: 'debit', label: 'Debit' }, { key: 'credit', label: 'Credit' }, { key: 'closing', label: 'Closing' }],
            rows: [...side('Liabilities', d.liabilities), ...side('Assets', d.assets)],
          };
        }
        return tableFrom(firstList(d), title);
      },
    };
  }

  profitLossCompare(): KovaTool {
    return {
      name: 'profit_loss_compare', group: 'reports', requiredActions: ['P_L_BALANCE_SHEET'], readOnly: true,
      description: 'Compare the profit and loss of TWO periods side by side: every income and expense head in both periods and the change. Use for "compare profit of April-June with July-September".',
      parameters: {
        fromDate: dateParam('the start day of the first period'), toDate: dateParam('the end day of the first period'),
        compareFromDate: dateParam('the start day of the second period'), compareToDate: dateParam('the end day of the second period'),
      },
      required: [],
      source: { service: 'FinancialStatementsService', method: 'getProfitLoss', http: 'GET' },
      run: async (a) => {
        const need: Array<[string, string]> = [['fromDate', 'first period from'], ['toDate', 'first period to'], ['compareFromDate', 'second period from'], ['compareToDate', 'second period to']];
        for (const [k, w] of need) if (!a[k]) throw new KovaNeedsInput(k, `Which day is the ${w} (YYYY-MM-DD)? Two periods are needed to compare.`);
        const [ra, rb]: any[] = await Promise.all([
          this.statements.getProfitLoss(String(a.fromDate), String(a.toDate), false),
          this.statements.getProfitLoss(String(a.compareFromDate), String(a.compareToDate), false),
        ]);
        // the earlier period is always the first one, so "change" always reads as later against earlier, whichever order the question named them
        const swap = String(a.fromDate) > String(a.compareFromDate);
        const da = (swap ? rb : ra)?.data ?? (swap ? rb : ra); const db = (swap ? ra : rb)?.data ?? (swap ? ra : rb);
        const [f1, t1, f2, t2] = swap ? [a.compareFromDate, a.compareToDate, a.fromDate, a.toDate] : [a.fromDate, a.toDate, a.compareFromDate, a.compareToDate];
        const nameA = `${f1} to ${t1}`; const nameB = `${f2} to ${t2}`;
        const heads = new Map<string, { side: string; code: string; head: string; a: number; b: number }>();
        const put = (list: any[], side: string, which: 'a' | 'b') => {
          for (const x of list ?? []) {
            const k = `${side}|${x.headCode}`;
            const cur = heads.get(k) ?? { side, code: String(x.headCode), head: String(x.headName), a: 0, b: 0 };
            cur[which] = money(x.amount); heads.set(k, cur);
          }
        };
        put(da?.income, 'Income', 'a'); put(da?.expenses, 'Expense', 'a'); put(db?.income, 'Income', 'b'); put(db?.expenses, 'Expense', 'b');
        const rows = [...heads.values()].map((h) => ({ side: h.side, code: h.code, head: h.head, a: h.a, b: h.b, change: money(h.b - h.a) }));
        const ta = da?.totals ?? {}; const tb = db?.totals ?? {};
        const netA = Number(ta.netResult) || 0; const netB = Number(tb.netResult) || 0;
        const better = netB - netA;
        return {
          title: `Profit and loss compared: ${nameA} with ${nameB}`,
          summary: `Earlier period result ${inr(netA)}, later period ${inr(netB)}: ${better === 0 ? 'no change' : `${better > 0 ? 'better' : 'lower'} by ${inr(Math.abs(better))}`}`,
          cards: [
            { label: `Result, ${nameA}`, value: inr(netA), tone: netA >= 0 ? 'good' : 'bad' },
            { label: `Result, ${nameB}`, value: inr(netB), tone: netB >= 0 ? 'good' : 'bad' },
            { label: 'Change', value: inr(Math.abs(better)), tone: better >= 0 ? 'good' : 'bad', note: better === 0 ? 'no change' : better > 0 ? 'better in the later period' : 'lower in the later period' },
          ],
          compare: true,
          columns: [{ key: 'side', label: 'Side' }, { key: 'code', label: 'Code' }, { key: 'head', label: 'Head' }, { key: 'a', label: nameA }, { key: 'b', label: nameB }, { key: 'change', label: 'Change' }],
          rows,
        };
      },
    };
  }

  profitLoss(): KovaTool {
    return {
      name: 'profit_loss', group: 'reports', requiredActions: ['P_L_BALANCE_SHEET'], readOnly: true,
      description: 'The profit and loss of the society between two days: income heads, expense heads and the surplus or deficit.',
      parameters: { fromDate: dateParam('the start day'), toDate: dateParam('the end day') }, required: [],
      source: { service: 'FinancialStatementsService', method: 'getProfitLoss', http: 'GET' },
      run: async (a) => {
        if (!a.fromDate || !a.toDate) throw new KovaNeedsInput(!a.fromDate ? 'fromDate' : 'toDate', 'For which period (from and to day, YYYY-MM-DD) do you want the profit and loss?');
        const r: any = await this.statements.getProfitLoss(String(a.fromDate), String(a.toDate), false);
        const d = r?.data ?? r;
        const t = d?.totals ?? {};
        const rows = [
          ...(d?.income ?? []).map((x: any) => ({ side: 'Income', head: x.headName, code: x.headCode, amount: money(x.amount) })),
          ...(d?.expenses ?? []).map((x: any) => ({ side: 'Expense', head: x.headName, code: x.headCode, amount: money(x.amount) })),
        ];
        return {
          title: `Profit and loss, ${a.fromDate} to ${a.toDate}`,
          summary: `Income ${inr(t.totalIncome)}, expense ${inr(t.totalExpense)}, ${t.result === 'DEFICIT' ? 'deficit' : 'surplus'} ${inr(Math.abs(Number(t.netResult) || 0))}`,
          cards: [
            { label: 'Income', value: inr(t.totalIncome) },
            { label: 'Expense', value: inr(t.totalExpense) },
            { label: t.result === 'DEFICIT' ? 'Deficit' : 'Surplus', value: inr(Math.abs(Number(t.netResult) || 0)), tone: t.result === 'DEFICIT' ? 'bad' : 'good' },
          ],
          chart: {
            kind: 'bar', title: 'Biggest income and expense heads',
            points: [
              ...[...(d?.income ?? [])].sort((x: any, y: any) => Math.abs(y.amount) - Math.abs(x.amount)).slice(0, 5).map((x: any) => ({ label: String(x.headName), value: money(x.amount), group: 'Income' })),
              ...[...(d?.expenses ?? [])].sort((x: any, y: any) => Math.abs(y.amount) - Math.abs(x.amount)).slice(0, 5).map((x: any) => ({ label: String(x.headName), value: money(x.amount), group: 'Expense' })),
            ],
          },
          columns: [{ key: 'side', label: 'Side' }, { key: 'code', label: 'Code' }, { key: 'head', label: 'Head' }, { key: 'amount', label: 'Amount' }],
          rows,
        };
      },
    };
  }

  newLoans(): KovaTool {
    return {
      name: 'new_loans', group: 'loans', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'Loans newly disbursed (given) between two days, with member, loan type, amount and date. Use for "new loans", "loans given this month".',
      parameters: { fromDate: dateParam('the start day'), toDate: dateParam('the end day') }, required: [],
      source: { service: 'LoanReportsService', method: 'getNewLoanDisbursed', http: 'POST_READ' },
      run: async (a) => {
        if (!a.fromDate || !a.toDate) throw new KovaNeedsInput(!a.fromDate ? 'fromDate' : 'toDate', 'For which period (from and to day, YYYY-MM-DD) do you want the new loans?');
        const r: any = await this.loans.getNewLoanDisbursed({ fromDate: String(a.fromDate), toDate: String(a.toDate), limit: 5000, offset: 0 } as any);
        return tableFrom(firstList(r), `Loans disbursed, ${a.fromDate} to ${a.toDate}`);
      },
    };
  }

  suretyRegister(): KovaTool {
    return {
      name: 'surety_register', group: 'loans', requiredActions: ['SURETY_REGISTER'], readOnly: true,
      description: 'The sureties (guarantors) of ONE member: for whom the member stands surety, or who stands surety for the loans of the member.',
      parameters: { memberNumber: memberParam }, required: ['memberNumber'],
      source: { service: 'LoanReportsService', method: 'getSuretyRegister', http: 'GET' },
      run: async (a) => {
        const r: any = await this.loans.getSuretyRegister({ memberNo: String(a.memberNumber), limit: 5000, offset: 0 } as any);
        return tableFrom(firstList(r), `Sureties of member ${a.memberNumber}`);
      },
    };
  }

  emiSchedule(): KovaTool {
    return {
      name: 'emi_schedule', group: 'loans', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The instalment (EMI) schedule of ONE loan with each due date, amount and whether it is paid. Needs the loan case number.',
      parameters: {
        caseNumber: { type: 'string', description: 'the loan case number (digits only)', pattern: '^\\d{1,12}$', fromUserText: true },
        memberNumber: memberParam,
      },
      required: ['caseNumber'],
      source: { service: 'LoanQueryService', method: 'getEmiScheduleFromMaster', http: 'GET' },
      run: async (a) => {
        const r: any = await this.loanQuery.getEmiScheduleFromMaster(String(a.caseNumber), { mbno: a.memberNumber ? String(a.memberNumber) : undefined } as any);
        return tableFrom(firstList(r?.data ?? r), `EMI schedule of loan ${a.caseNumber}`);
      },
    };
  }

  demandList(): KovaTool {
    return {
      name: 'demand_list', group: 'demand', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The demand list of ONE month: every member with the demand, and whether it is paid or unpaid. Use for "demand of December", "who has not paid the demand".',
      parameters: {
        month: { type: 'string', description: 'the month as three letters, for example DEC', enum: MONTHS, fromUserText: true },
        year: { type: 'string', description: 'the year as four digits', pattern: '^\\d{4}$', fromUserText: true },
        status: { type: 'string', description: 'Unpaid to see only members who have not paid', enum: ['Unpaid', 'Paid'] },
      },
      required: [],
      source: { service: 'DemandReportService', method: 'getDemandList', http: 'POST_READ' },
      run: async (a) => {
        if (!a.month) throw new KovaNeedsInput('month', 'For which month (for example DEC) do you want the demand list?');
        if (!a.year) throw new KovaNeedsInput('year', 'For which year (four digits) do you want the demand list?');
        const all: any[] = await this.demand.getDemandList({ month: String(a.month).toUpperCase(), year: String(a.year) } as any);
        const list = a.status ? all.filter((r) => r.status === a.status) : all;
        const total = list.reduce((s, r) => s + (Number(r.totalDemand) || 0), 0);
        return {
          title: `Demand list ${String(a.month).toUpperCase()} ${a.year}${a.status ? ` (${a.status})` : ''}`,
          summary: `${list.length} member(s), total demand ${inr(money(total))}`,
          cards: [
            { label: 'Members', value: inr(list.length) },
            { label: 'Total demand', value: inr(money(total)) },
            { label: 'Paid', value: inr(list.filter((r) => r.status === 'Paid').length), tone: 'good' },
            { label: 'Unpaid', value: inr(list.filter((r) => r.status !== 'Paid').length), tone: list.some((r) => r.status !== 'Paid') ? 'bad' : 'neutral', note: `balance ${inr(money(list.reduce((s, r) => s + (Number(r.balance) || 0), 0)))}` },
          ],
          chart: { kind: 'bar', title: 'Members paid and unpaid', points: [{ label: 'Paid', value: list.filter((r) => r.status === 'Paid').length }, { label: 'Unpaid', value: list.filter((r) => r.status !== 'Paid').length }] },
          columns: [{ key: 'memberNo', label: 'Member no' }, { key: 'memberName', label: 'Name' }, { key: 'loanCaseNo', label: 'Loan case' }, { key: 'totalDemand', label: 'Demand' }, { key: 'balance', label: 'Balance' }, { key: 'status', label: 'Status' }],
          rows: list.map((r) => ({ memberNo: r.memberNo, memberName: r.memberName, loanCaseNo: r.loanCaseNo ?? '', totalDemand: money(r.totalDemand), balance: money(r.balance), status: r.status })),
        };
      },
    };
  }

  explainRule(): KovaTool {
    return {
      name: 'explain_rule', group: 'help', requiredActions: [], readOnly: true,
      description: 'Explain a business rule or how something is calculated or done in the software (penalty, EMI, interest, eligibility, steps of a window), quoted from the written guides.',
      parameters: { topic: { type: 'string', description: 'the rule or topic the person asks about, in their own words', fromUserText: true } }, required: ['topic'],
      source: { service: 'KnowledgeService', method: 'search', http: 'GET' },
      run: async (a) => {
        const hits = this.knowledge.search(String(a.topic), 3);
        if (!hits.length) throw new KovaNeedsInput('topic', 'I could not find that in the guides. Can you say which rule or window you mean?');
        return {
          title: `Guide passages for "${a.topic}"`,
          summary: `${hits.length} passage(s) from the written guides. Rules and numbers are quoted as written.`,
          columns: [{ key: 'source', label: 'Guide' }, { key: 'heading', label: 'Section' }, { key: 'text', label: 'Text' }],
          rows: hits.map((h) => ({ source: h.source, heading: h.heading, text: h.text })),
        };
      },
    };
  }

  aiUsageReport(): KovaTool {
    return {
      name: 'ai_usage_report', group: 'admin', requiredActions: [], adminOnly: true, readOnly: true,
      description: 'How the assistant itself was used in the last 24 hours: questions, answered, failed, average speed and helpful votes, and which model runs it.',
      parameters: {}, required: [],
      source: { service: 'AiChatService', method: 'health', http: 'GET' },
      run: async () => {
        const h: any = await this.chat.health();
        const l = h?.last24h ?? {};
        const rows = [
          ['Model', h?.providers?.localModel ?? 'none'], ['Runs only on this computer', h?.providers?.localOnly ? 'Yes' : 'No'],
          ['Questions (24 hours)', l.total ?? 0], ['Answered', l.ok ?? 0], ['Could not answer', l.unavailable ?? 0], ['Rate limited', l.rateLimited ?? 0],
          ['Average answer time (ms)', l.avgLatencyMs ?? 0], ['Helpful votes', l.helpful ?? 0], ['Not helpful votes', l.notHelpful ?? 0],
        ].map(([item, value]) => ({ item, value }));
        return { title: 'Assistant usage, last 24 hours', summary: `${l.total ?? 0} question(s), ${l.ok ?? 0} answered`, columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows };
      },
    };
  }
}
