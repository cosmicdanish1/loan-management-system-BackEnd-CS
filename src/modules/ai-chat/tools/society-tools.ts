import { Injectable, OnModuleInit } from '@nestjs/common';
import { DashboardSummaryService } from '../../notice/services/dashboard-summary.service';
import { NoticeService } from '../../notice/services/notice.service';
import { SocietyCalendarService } from '../../society-calendar/society-calendar.service';
import { FinancialYearService } from '../../admin/services/financial-year.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
/** A date as YYYY-MM-DD. A Date object (a timestamp column) is read in local time, the way the screens show it; text keeps its first ten characters. */
const day = (v: unknown): string => {
  if (!v) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return String(v).slice(0, 10);
};

/**
 * Kova AI society tools (ES-1195). All wrap the same read services the dashboard uses, with the same rights.
 *  - dashboard_summary -> DashboardSummaryService.getSummary (deposits, applications, members, demand figures)
 *  - cash_trend        -> DashboardSummaryService.getCashTrend (cash in hand per day)
 *  - notices           -> NoticeService.findAll (what the person already sees on the notice board)
 *  - calendar_upcoming -> SocietyCalendarService.upcoming (holidays and events in the next days, staff view)
 *  - financial_year_status -> FinancialYearService.getFinancialYears (administrators only: its screen is limited to Admin/Manager roles)
 */
@Injectable()
export class KovaSocietyTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly dashboard: DashboardSummaryService,
    private readonly notices: NoticeService,
    private readonly calendar: SocietyCalendarService,
    private readonly years: FinancialYearService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.dashboardSummary());
    this.registry.register(this.cashTrend());
    this.registry.register(this.noticeBoard());
    this.registry.register(this.calendarUpcoming());
    this.registry.register(this.financialYearStatus());
  }

  dashboardSummary(): KovaTool {
    return {
      name: 'dashboard_summary',
      group: 'society',
      description: 'The society dashboard figures: deposits, savings, shares, loan applications pending and sanctioned, new members, demand and recovery this month.',
      parameters: {},
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'DashboardSummaryService', method: 'getSummary', http: 'GET' },
      run: async () => {
        const s: any = await this.dashboard.getSummary();
        const rows: Array<Record<string, unknown>> = [];
        const add = (area: string, item: string, count: unknown, amount?: unknown) => rows.push({ area, item, count: count ?? '', amount: amount === undefined ? '' : money(amount) });
        if (s.deposits) {
          add('Deposits', 'Fixed and recurring deposits', s.deposits.fixedRecurring?.count, s.deposits.fixedRecurring?.amount);
          if (s.deposits.savings) add('Deposits', 'Savings accounts', s.deposits.savings.count, s.deposits.savings.amount);
          add('Deposits', 'Shares', '', s.deposits.shares);
          add('Deposits', 'Compulsory deposit', '', s.deposits.compulsory);
        }
        if (s.applications) {
          add('Loan applications', 'Pending', s.applications.pending?.count, s.applications.pending?.amount);
          add('Loan applications', 'Sanctioned, not yet paid', s.applications.sanctioned?.count, s.applications.sanctioned?.amount);
          add('Loan applications', 'Disbursed this month', s.applications.disbursedThisMonth?.count, s.applications.disbursedThisMonth?.amount);
        }
        if (s.members) { add('Members', 'New this month', s.members.newThisMonth); add('Members', 'New last month', s.members.newLastMonth); }
        if (s.demand) {
          add('Demand', 'Demand this month', s.demand.members, s.demand.demand);
          add('Demand', 'Recovered', s.demand.paidMembers, s.demand.recovered);
        }
        return {
          title: 'Society dashboard',
          summary: `As of ${day(s.generatedAt)}`,
          columns: [{ key: 'area', label: 'Area' }, { key: 'item', label: 'Item' }, { key: 'count', label: 'Count' }, { key: 'amount', label: 'Amount' }],
          rows,
        };
      },
    };
  }

  cashTrend(): KovaTool {
    return {
      name: 'cash_trend',
      group: 'society',
      description: 'Cash in hand day by day for the last few days: opening, receipts, payments and closing for each day.',
      parameters: { days: { type: 'integer', description: 'how many days to show, 1 to 31 (default 7)', minimum: 1, maximum: 31, fromUserText: true } },
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'DashboardSummaryService', method: 'getCashTrend', http: 'GET' },
      run: async (args) => {
        const days = Math.min(Math.max(Math.trunc(Number(args.days)) || 7, 1), 31);
        const rows: any[] = await this.dashboard.getCashTrend(days);
        return {
          title: `Cash in hand, last ${days} day(s)`,
          summary: rows.length ? `Closing today ${money(rows[rows.length - 1].closing)}` : 'No data',
          columns: [{ key: 'date', label: 'Date' }, { key: 'opening', label: 'Opening' }, { key: 'receipts', label: 'Receipts' }, { key: 'payments', label: 'Payments' }, { key: 'closing', label: 'Closing' }],
          rows: rows.map((r) => ({ date: r.date, opening: money(r.opening), receipts: money(r.receipts), payments: money(r.payments), closing: money(r.closing) })),
        };
      },
    };
  }

  noticeBoard(): KovaTool {
    return {
      name: 'notices',
      group: 'society',
      description: 'The notices on the notice board that this person can see (important first).',
      parameters: {},
      required: [],
      requiredActions: [],
      readOnly: true,
      source: { service: 'NoticeService', method: 'findAll', http: 'GET' },
      run: async (_args, ctx) => {
        const list: any[] = await this.notices.findAll({ username: String(ctx.username ?? 'unknown'), isAdmin: false } as any);
        return {
          title: 'Notice board',
          summary: `${list.length} notice(s)`,
          columns: [{ key: 'title', label: 'Title' }, { key: 'message', label: 'Message' }, { key: 'type', label: 'Type' }, { key: 'important', label: 'Important' }, { key: 'postedBy', label: 'Posted by' }, { key: 'posted', label: 'Posted on' }],
          rows: list.map((n) => ({ title: n.title, message: String(n.message ?? '').slice(0, 300), type: n.type ?? '', important: n.isImportant ? 'Yes' : '', postedBy: n.postedBy, posted: day(n.createdAt) })),
        };
      },
    };
  }

  financialYearStatus(): KovaTool {
    return {
      name: 'financial_year_status',
      group: 'society',
      description: 'The financial years of the society: which one is current, which are closed and which are still open, with start and end dates.',
      parameters: {},
      required: [],
      requiredActions: [],
      adminOnly: true,
      readOnly: true,
      source: { service: 'FinancialYearService', method: 'getFinancialYears', http: 'GET' },
      run: async () => {
        const list: any[] = await this.years.getFinancialYears();
        const today = day(new Date());
        const label = (y: any): string => {
          if (y.closedAt) return 'Closed';
          const start = day(y.startDate), end = day(y.endDate);
          if (start && end && start <= today && today <= end) return 'Current (open)';
          if (end && end < today) return 'Ended, not closed yet';
          return 'Upcoming';
        };
        const current = list.find((y) => label(y) === 'Current (open)');
        const behind = list.filter((y) => label(y) === 'Ended, not closed yet').length;
        return {
          title: 'Financial years',
          summary: `${current ? `Current year: ${current.yearCode} (${day(current.startDate)} to ${day(current.endDate)})` : 'No current year found'}${behind ? `; ${behind} ended year(s) not closed yet` : ''}`,
          columns: [{ key: 'year', label: 'Year code' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'status', label: 'Status' }, { key: 'closed', label: 'Closed on' }],
          rows: list.map((y) => ({ year: y.yearCode, from: day(y.startDate), to: day(y.endDate), status: label(y), closed: day(y.closedAt) })),
        };
      },
    };
  }

  calendarUpcoming(): KovaTool {
    return {
      name: 'calendar_upcoming',
      group: 'society',
      description: 'Holidays and society events coming up in the next days (default 15).',
      parameters: { days: { type: 'integer', description: 'how many days ahead, 1 to 366 (default 15)', minimum: 1, maximum: 366, fromUserText: true } },
      required: [],
      requiredActions: [],
      readOnly: true,
      source: { service: 'SocietyCalendarService', method: 'upcoming', http: 'GET' },
      run: async (args) => {
        const days = Math.min(Math.max(Math.trunc(Number(args.days)) || 15, 1), 366);
        if (!Number.isFinite(days)) throw new KovaNeedsInput('days', 'For how many days ahead?');
        const list: any[] = await this.calendar.upcoming(days, false);
        return {
          title: `Calendar, next ${days} day(s)`,
          summary: `${list.length} event(s)`,
          columns: [{ key: 'title', label: 'Event' }, { key: 'type', label: 'Type' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'left', label: 'Days left' }],
          rows: list.map((e) => ({ title: e.title, type: e.type, from: day(e.startDate), to: day(e.endDate), left: e.ongoing ? 'Ongoing' : e.daysLeft })),
        };
      },
    };
  }
}
