import { Injectable, OnModuleInit } from '@nestjs/common';
import { MemberBalanceService } from '../../member/services-v2/member-balance.service';
import { UtilitiesService } from '../../utilities/utilities.service';
import { RdInterestCalculationService } from '../../rd/services/rd-interest-calculation.service';
import { FinancialYearService } from '../../admin/services/financial-year.service';
import { DashboardSummaryService } from '../../notice/services/dashboard-summary.service';
import { GroupInsuranceService } from '../../group-insurance/group-insurance.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
const MEMBER_NO = '^\\d{4,12}$';

/**
 * Kova AI deposit tools (ES-1192). All wrap existing read services with the same rights as their screens.
 * Fixed deposits: the client has not defined FD behaviour, so nothing here changes or interprets FD rules. The tools only LIST what the
 * existing screens already list (FD accounts, maturities); the owner asked for that read-only view on 2026-12-19.
 *  - member_balance       -> MemberBalanceService.getMemberBalance (shares, CD/RD, FRS, loans, net)
 *  - deposit_accounts     -> UtilitiesService.getFdRdSbAccounts (RD or savings accounts of one member)
 *  - group_insurance_status -> GroupInsuranceService.context (financial years and the insurance run posted for each)
 *  - maturities_due       -> DashboardSummaryService.getSummary (deposits maturing this month, the dashboard widget)
 *  - rd_interest_preview  -> RdInterestCalculationService.previewTotalInterest (one member, one financial year, nothing posted)
 */
@Injectable()
export class KovaDepositTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly balances: MemberBalanceService,
    private readonly utilities: UtilitiesService,
    private readonly insurance: GroupInsuranceService,
    private readonly dashboard: DashboardSummaryService,
    private readonly rdInterest: RdInterestCalculationService,
    private readonly years: FinancialYearService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.memberBalance());
    this.registry.register(this.depositAccounts());
    this.registry.register(this.groupInsuranceStatus());
    this.registry.register(this.maturitiesDue());
    this.registry.register(this.rdInterestPreview());
  }

  memberBalance(): KovaTool {
    return {
      name: 'member_balance',
      group: 'deposits',
      description: 'The balances of ONE member: shares, compulsory deposit, FRS, loans, total assets, total liabilities and net balance.',
      parameters: { memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true } },
      required: ['memberNumber'],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'MemberBalanceService', method: 'getMemberBalance', http: 'GET' },
      run: async (args) => {
        const b: any = await this.balances.getMemberBalance(String(args.memberNumber));
        const items: any[] = Array.isArray(b?.balanceItems) ? b.balanceItems : [];
        return {
          title: `Balances of ${b?.memberInfo?.memberName || 'member'} (${args.memberNumber})`,
          summary: `Assets ${money(b?.summary?.totalAssets)}, liabilities ${money(b?.summary?.totalLiabilities)}, net ${money(b?.summary?.netBalance)}`,
          columns: [{ key: 'head', label: 'Head' }, { key: 'type', label: 'Type' }, { key: 'balance', label: 'Balance' }],
          rows: items.map((i) => ({ head: i.headName, type: i.type === 'liability' ? 'Loan (owed)' : 'Asset', balance: money(Math.abs(Number(i.balance) || 0)) })),
        };
      },
    };
  }

  depositAccounts(): KovaTool {
    return {
      name: 'deposit_accounts',
      group: 'deposits',
      description: 'List the fixed deposit (FD) accounts, recurring deposit (RD) accounts or the savings (SB) account of ONE member with amount or balance.',
      parameters: {
        memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true },
        kind: { type: 'string', description: 'FD for fixed deposits, RD for recurring deposit accounts, SB for the savings account', enum: ['FD', 'RD', 'SB'] },
      },
      required: ['memberNumber', 'kind'],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'UtilitiesService', method: 'getFdRdSbAccounts', http: 'GET' },
      run: async (args) => {
        const asked = String(args.kind).toUpperCase();
        const kind: 'FD' | 'RD' | 'SB' = asked === 'SB' ? 'SB' : asked === 'FD' ? 'FD' : 'RD';
        const rows: any[] = await this.utilities.getFdRdSbAccounts(Number(args.memberNumber), kind);
        return {
          title: `${kind === 'SB' ? 'Savings' : kind === 'FD' ? 'Fixed deposit' : 'RD'} accounts of member ${args.memberNumber}`,
          summary: `${rows.length} account(s)`,
          columns: [{ key: 'accountNo', label: 'Account no' }, { key: 'certNo', label: 'Certificate' }, { key: 'amount', label: kind === 'SB' ? 'Balance' : 'Amount' }, { key: 'depDate', label: 'Opened on' }],
          rows: rows.map((r) => ({ accountNo: r.accountNo, certNo: r.certNo ?? '', amount: money(r.amount), depDate: r.depDate ? String(r.depDate).slice(0, 10) : '' })),
        };
      },
    };
  }

  maturitiesDue(): KovaTool {
    return {
      name: 'maturities_due',
      group: 'deposits',
      description: 'Deposits (fixed and recurring) that mature this month: account, member, name, maturity date and maturity amount.',
      parameters: {},
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'DashboardSummaryService', method: 'getSummary', http: 'GET' },
      run: async () => {
        const s: any = await this.dashboard.getSummary();
        const list: any[] = Array.isArray(s?.maturities) ? s.maturities : [];
        return {
          title: 'Deposits maturing this month',
          summary: `${list.length} deposit(s), total ${money(list.reduce((t, m) => t + (Number(m.amount) || 0), 0))}`,
          columns: [{ key: 'accountNo', label: 'Account no' }, { key: 'kind', label: 'Kind' }, { key: 'memberNo', label: 'Member no' }, { key: 'name', label: 'Name' }, { key: 'date', label: 'Matures on' }, { key: 'amount', label: 'Amount' }],
          rows: list.map((m) => ({ accountNo: m.accountNo, kind: m.kind === 'F' ? 'FD' : m.kind === 'R' ? 'RD' : m.kind ?? '', memberNo: m.memberNo, name: m.name ?? '', date: m.date ? String(m.date).slice(0, 10) : '', amount: money(m.amount) })),
        };
      },
    };
  }

  rdInterestPreview(): KovaTool {
    return {
      name: 'rd_interest_preview',
      group: 'deposits',
      description: 'Preview the recurring deposit (RD) interest of ONE member for a financial year: interest on instalments, interest on the opening balance and the total. Nothing is posted.',
      parameters: {
        memberNumber: { type: 'string', description: 'the member number (digits only)', pattern: MEMBER_NO, fromUserText: true },
        financialYear: { type: 'string', description: 'the financial year as the person said it, for example 2025-26 (optional, default the current year)', pattern: '^\\d{4}(-\\d{2,4})?$', fromUserText: true },
      },
      required: ['memberNumber'],
      requiredActions: ['RD_INTEREST', 'FIN_YEAR_CLOSING'],
      readOnly: true,
      source: { service: 'RdInterestCalculationService', method: 'previewTotalInterest', http: 'GET' },
      run: async (args) => {
        const all: any[] = await this.years.getFinancialYears();
        const wanted = args.financialYear ? Number(String(args.financialYear).slice(0, 4)) : null;
        const pick = wanted !== null
          ? all.find((y) => y.startDate && new Date(y.startDate).getFullYear() === wanted)
          : await this.years.getCurrentFinancialYear();
        if (!pick) throw new KovaNeedsInput('financialYear', wanted !== null ? `There is no financial year starting in ${wanted}. Which year do you mean (for example 2025-26)?` : 'Which financial year (for example 2025-26)?');
        const p: any = await this.rdInterest.previewTotalInterest(String(args.memberNumber), Number(pick.yearCode));
        const year = `${new Date(pick.startDate).getFullYear()}-${String((new Date(pick.startDate).getFullYear() + 1) % 100).padStart(2, '0')}`;
        return {
          title: `RD interest preview of member ${args.memberNumber}, ${year}`,
          summary: `Total interest ${money(p?.totalInterest)} (nothing is posted)`,
          columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }],
          rows: [
            { item: 'Full interest eligible', value: p?.fullInterestEligible ? 'Yes' : 'No' },
            { item: 'Interest on instalments', value: money(p?.installmentInterest?.totalInterest) },
            { item: 'Interest on opening balance', value: money(p?.openingBalanceInterest?.totalInterest) },
            { item: 'Total interest', value: money(p?.totalInterest) },
          ],
        };
      },
    };
  }

  groupInsuranceStatus(): KovaTool {
    return {
      name: 'group_insurance_status',
      group: 'deposits',
      description: 'Group insurance: for each financial year, whether the insurance run is posted, the total charged and how many members were charged.',
      parameters: {},
      required: [],
      requiredActions: ['GROUP_INSURANCE'],
      readOnly: true,
      source: { service: 'GroupInsuranceService', method: 'context', http: 'GET' },
      run: async () => {
        const c: any = await this.insurance.context();
        const years: any[] = Array.isArray(c?.years) ? c.years : [];
        return {
          title: 'Group insurance by financial year',
          summary: `Today ${c?.today}; current year ${years.find((y) => y.yearcode === c?.currentYearcode)?.label ?? 'unknown'}`,
          columns: [{ key: 'year', label: 'Financial year' }, { key: 'closed', label: 'Year closed' }, { key: 'run', label: 'Insurance run' }, { key: 'members', label: 'Members charged' }, { key: 'total', label: 'Total charged' }, { key: 'date', label: 'Posted on' }],
          rows: years.map((y) => ({
            year: y.label,
            closed: y.closed ? 'Yes' : 'No',
            run: y.run ? String(y.run.status ?? 'Posted') : 'Not posted',
            members: y.run?.charged_members ?? y.run?.chargedMembers ?? '',
            total: y.run ? money(y.run.total_charged ?? y.run.totalCharged) : '',
            date: y.run?.posting_date ?? y.run?.postingDate ?? '',
          })),
        };
      },
    };
  }
}
