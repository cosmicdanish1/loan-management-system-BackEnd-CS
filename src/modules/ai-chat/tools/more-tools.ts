import { Injectable, OnModuleInit } from '@nestjs/common';
import { DepositReportsService } from '../../report/services-v2/deposit-reports.service';
import { CashBookReportsService } from '../../report/services-v2/cash-book-reports.service';
import { UtilityReportsService } from '../../report/services-v2/utility-reports.service';
import { LoanRepaymentService } from '../../loan/services-v2/loan-repayment.service';
import { LoanEarlyClosureHoldService } from '../../loan/services-v2/early-closure/loan-early-closure-hold.service';
import { DayBookService } from '../../daybook/daybook.service';
import { MemberCrudService } from '../../member/services-v2/member-crud.service';
import { UserManagementService } from '../../admin/services/user-management.service';
import { SystemUpdateService } from '../../system-update/system-update.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';
import { firstList, SECRET_KEY, tableFrom } from './statement-tools';

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
const MEMBER_NO = '^\\d{4,12}$';
const DATE = '^\\d{4}-\\d{2}-\\d{2}$';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const memberParam = { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true } as const;
const dateParam = (what: string) => ({ type: 'string', description: `${what} as YYYY-MM-DD`, pattern: DATE, fromUserText: true }) as const;
const label = (key: string): string => key.replace(/([A-Z])/g, ' $1').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase()).trim();

/** Plain values of one record as Item / Value rows (nested values and secrets are left out). */
function recordRows(o: any, max = 24): Array<{ item: string; value: unknown }> {
  return Object.entries(o ?? {})
    .filter(([k, v]) => !SECRET_KEY.test(k) && (v === null || typeof v !== 'object'))
    .slice(0, max)
    .map(([k, v]) => ({ item: label(k), value: typeof v === 'number' ? money(v) : v ?? '' }));
}

/**
 * Kova AI tools, last batch (ES-1189, 1190, 1191, 1193, 1194, 1196, 1197). Same rules as the others: wrap an existing read service, same
 * window right as its screen, nothing writes. The early-closure quote is the screen's own read-only quote (nothing is closed or posted).
 */
@Injectable()
export class KovaMoreTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly deposits: DepositReportsService,
    private readonly ledger: CashBookReportsService,
    private readonly utility: UtilityReportsService,
    private readonly repayment: LoanRepaymentService,
    private readonly closureHold: LoanEarlyClosureHoldService,
    private readonly day: DayBookService,
    private readonly members: MemberCrudService,
    private readonly users: UserManagementService,
    private readonly update: SystemUpdateService,
  ) {}

  onModuleInit(): void {
    for (const t of this.all()) this.registry.register(t);
  }

  all(): KovaTool[] {
    return [this.bankLedger(), this.daybookSb(), this.passbook(), this.earlyClosureQuote(), this.recoveryDetails(), this.memberList(), this.userList(), this.systemStatus(), this.supportDraft()];
  }

  bankLedger(): KovaTool {
    return {
      name: 'bank_ledger', group: 'statements', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The ledger of ONE bank account head between two days: every posting. Use only when a bank and a bank head code such as A1004 are given.',
      parameters: { bankHeadCode: { type: 'string', description: 'the bank account head code, for example A1004', pattern: '^[A-Za-z]\\d{3,6}$', fromUserText: true }, fromDate: dateParam('the start day'), toDate: dateParam('the end day') },
      required: ['bankHeadCode'],
      source: { service: 'CashBookReportsService', method: 'getBankDetailLedger', http: 'POST_READ' },
      run: async (a) => {
        if (!a.fromDate || !a.toDate) throw new KovaNeedsInput(!a.fromDate ? 'fromDate' : 'toDate', 'For which period (from and to day, YYYY-MM-DD) do you want the bank ledger?');
        const r: any = await this.ledger.getBankDetailLedger({ bank_head_code: String(a.bankHeadCode).toUpperCase(), from_date: String(a.fromDate), to_date: String(a.toDate), limit: 5000, offset: 0 } as any);
        return tableFrom(firstList(r), `Bank ledger of ${String(a.bankHeadCode).toUpperCase()}, ${a.fromDate} to ${a.toDate}`);
      },
    };
  }

  daybookSb(): KovaTool {
    return {
      name: 'day_book_sb', group: 'reports', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The savings (SB) day book of ONE day: every savings deposit and withdrawal of that day. Use only when the person says savings day book or SB day book.',
      parameters: { date: dateParam('the day') }, required: [],
      source: { service: 'DayBookService', method: 'getDayBookSBReport', http: 'GET' },
      run: async (a) => {
        if (!a.date) throw new KovaNeedsInput('date', 'For which day (YYYY-MM-DD) do you want the savings day book?');
        const r: any = await this.day.getDayBookSBReport(String(a.date));
        return tableFrom(firstList(r), `Savings day book of ${a.date}`);
      },
    };
  }

  passbook(): KovaTool {
    return {
      name: 'passbook', group: 'statements', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'The passbook lines of ONE member (what would be printed in the passbook): dated entries with balance. Use when the person says passbook.',
      parameters: { memberNumber: memberParam, fromDate: dateParam('the start day (optional)'), toDate: dateParam('the end day (optional)') }, required: ['memberNumber'],
      source: { service: 'DepositReportsService', method: 'getPassBookPrinting', http: 'GET' },
      run: async (a) => {
        const r: any = await this.deposits.getPassBookPrinting({ memberNo: String(a.memberNumber), fromDate: a.fromDate as any, toDate: a.toDate as any });
        return tableFrom(firstList(r), `Passbook of member ${a.memberNumber}`);
      },
    };
  }

  earlyClosureQuote(): KovaTool {
    return {
      name: 'early_closure_quote', group: 'loans', requiredActions: ['LOAN_EARLY_CLOSURE'], readOnly: true,
      description: 'What ONE loan would cost to close early today (or on a given day): outstanding principal, interest and the total to pay. A quote only; nothing is closed.',
      parameters: { caseNumber: { type: 'string', description: 'the loan case number (digits only)', pattern: '^\\d{1,12}$', fromUserText: true }, memberNumber: memberParam, closureDate: dateParam('the closing day (optional)') },
      required: ['caseNumber'],
      source: { service: 'LoanRepaymentService', method: 'calculateEarlyClosure', http: 'POST_READ' },
      run: async (a) => {
        const asked = a.closureDate ? new Date(`${a.closureDate}T00:00:00`) : undefined;
        if (asked) await this.closureHold.assertClosureDateAllowed(asked);
        const date = asked ?? (await this.closureHold.defaultClosureDate());
        const r: any = await this.repayment.calculateEarlyClosure(String(a.caseNumber), date, 0, true, a.memberNumber ? String(a.memberNumber) : undefined, false, false, undefined);
        const flat = recordRows(r?.data ?? r);
        return { title: `Early-closure quote of loan ${a.caseNumber}`, summary: 'A quote only; nothing is closed or posted.', columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows: flat };
      },
    };
  }

  recoveryDetails(): KovaTool {
    return {
      name: 'recovery_details', group: 'demand', requiredActions: ANY_WINDOW_RIGHT, readOnly: true,
      description: 'Whether the demand of ONE member for ONE month was recovered (paid): the demand, the amount recovered and what is left.',
      parameters: {
        memberNumber: memberParam,
        month: { type: 'string', description: 'the month as three letters, for example DEC', enum: MONTHS, fromUserText: true },
        year: { type: 'string', description: 'the year as four digits', pattern: '^\\d{4}$', fromUserText: true },
      },
      required: ['memberNumber'],
      source: { service: 'UtilityReportsService', method: 'getRecoveryDetails', http: 'GET' },
      run: async (a) => {
        if (!a.month) throw new KovaNeedsInput('month', 'For which month (for example DEC) do you want the recovery?');
        if (!a.year) throw new KovaNeedsInput('year', 'For which year (four digits) do you want the recovery?');
        const r: any = await this.utility.getRecoveryDetails({ memberNo: String(a.memberNumber), month: String(a.month).toUpperCase(), year: Number(a.year) });
        const list = firstList(r);
        return list.length ? tableFrom(list, `Recovery of member ${a.memberNumber}, ${String(a.month).toUpperCase()} ${a.year}`)
          : { title: `Recovery of member ${a.memberNumber}, ${String(a.month).toUpperCase()} ${a.year}`, summary: '', columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows: recordRows(r?.data ?? r) };
      },
    };
  }

  memberList(): KovaTool {
    return {
      name: 'member_list', group: 'members', requiredActions: ['MEMBER_MASTER', 'MEMBER_STATUS', 'MEMBER_COMPLETE_DETAIL', 'MEMBER_LEDGER'], readOnly: true,
      description: 'A list of members, optionally only ACTIVE or INACTIVE ones or those matching a word in the name, phone or number. Use for "list members", "inactive members".',
      parameters: {
        status: { type: 'string', description: 'ACTIVE or INACTIVE (optional)', enum: ['ACTIVE', 'INACTIVE'] },
        search: { type: 'string', description: 'a word of the name, number or phone (optional)', fromUserText: true },
      },
      required: [],
      source: { service: 'MemberCrudService', method: 'findAll', http: 'GET' },
      run: async (a) => {
        const r: any = await this.members.findAll({ status: a.status as any, search: a.search as any, page: 1, limit: 100, sortBy: 'memberNumber', sortOrder: 'ASC' } as any);
        const list = firstList(r);
        const total = Number(r?.total ?? r?.meta?.total ?? list.length);
        const t = tableFrom(list, `Members${a.status ? ` (${String(a.status).toLowerCase()})` : ''}${a.search ? ` matching "${a.search}"` : ''}`, `${total} member(s)${total > list.length ? `, the first ${list.length} shown` : ''}`);
        return t;
      },
    };
  }

  userList(): KovaTool {
    return {
      name: 'user_list', group: 'admin', requiredActions: ['USER_MANAGEMENT'], readOnly: true,
      description: 'The users of the software: username, level and whether the user is active. Optionally only active or inactive users, or matching a name.',
      parameters: {
        active: { type: 'string', description: 'yes for active users only, no for inactive users only (optional)', enum: ['yes', 'no'] },
        username: { type: 'string', description: 'part of the username (optional)', fromUserText: true },
      },
      required: [],
      source: { service: 'UserManagementService', method: 'findAllUsers', http: 'GET' },
      run: async (a) => {
        const r: any = await this.users.findAllUsers(1, 100, undefined, a.active ? a.active === 'yes' : undefined, a.username ? String(a.username) : undefined);
        const list = firstList({ rows: r?.users ?? [] });
        return tableFrom(list, 'Users', `${Number(r?.total ?? list.length)} user(s)${Number(r?.total) > list.length ? `, the first ${list.length} shown` : ''}`);
      },
    };
  }

  systemStatus(): KovaTool {
    return {
      name: 'system_status', group: 'admin', requiredActions: [], adminOnly: true, readOnly: true,
      description: 'The status of the server software: version, whether it can update itself, whether the backup tool is found and whether an update is waiting.',
      parameters: {}, required: [],
      source: { service: 'SystemUpdateService', method: 'getStatus', http: 'GET' },
      run: async () => {
        const s: any = this.update.getStatus();
        const rows = recordRows(s).filter((x) => !/install ?dir|service ?name/i.test(x.item));
        return { title: 'System status', summary: `Backend version ${s?.currentVersion ?? 'unknown'}`, columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows };
      },
    };
  }

  supportDraft(): KovaTool {
    return {
      name: 'support_draft', group: 'help', requiredActions: [], readOnly: true,
      description: 'Prepare a short Support Desk message about a problem, ready to copy, with a button to open the Support Desk. Use when the person wants to report a problem or raise a query.',
      parameters: { problem: { type: 'string', description: 'the problem, in the person\'s own words', fromUserText: true } }, required: ['problem'],
      source: { service: 'KovaSupportDraft', method: 'draft', http: 'GET' },
      run: async (a, ctx) => {
        const problem = String(a.problem).trim().slice(0, 500);
        const draft = [`Problem: ${problem}`, `Reported by: ${ctx.username}`, 'What I was doing: ', 'What I expected: ', 'What happened instead: '].join('\n');
        return {
          title: 'Support Desk message (draft)',
          summary: 'Copy this into a new Support Desk query and fill in the blank lines. Nothing has been sent.',
          columns: [{ key: 'draft', label: 'Draft' }],
          rows: [{ draft }],
          openActions: [{ action: 'SUPPORT_DESK', title: 'Open Support Desk' }],
        };
      },
    };
  }
}
