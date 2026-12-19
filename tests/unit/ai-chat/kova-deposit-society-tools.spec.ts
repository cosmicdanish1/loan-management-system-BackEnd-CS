import { KovaDepositTools } from '../../../src/modules/ai-chat/tools/deposit-tools';
import { KovaSocietyTools } from '../../../src/modules/ai-chat/tools/society-tools';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';

const reg = () => new KovaToolRegistry({} as any);
const ctx = { userId: 1, username: 'u', userText: '', allowed: null };

describe('Kova deposit tools (ES-1192)', () => {
  const balances: any = { getMemberBalance: jest.fn().mockResolvedValue({
    memberInfo: { memberName: 'A B' }, summary: { totalAssets: 1500.5, totalLiabilities: 400, netBalance: 1100.5 },
    balanceItems: [{ headName: 'Share Amount', balance: 1000.456, type: 'asset' }, { headName: 'Regular Loan', balance: -400, type: 'liability' }],
  }) };
  const utilities: any = { getFdRdSbAccounts: jest.fn().mockResolvedValue([{ accountNo: 7, certNo: 'C1', amount: '5000.50', depDate: '2025-04-01T00:00:00Z' }]) };
  const insurance: any = { context: jest.fn().mockResolvedValue({ today: '2026-12-19', currentYearcode: 2, years: [{ yearcode: 2, label: '2026-27', closed: false, run: { status: 'POSTED', charged_members: 10, total_charged: 1000, posting_date: '2026-04-01' } }, { yearcode: 1, label: '2025-26', closed: true, run: null }] }) };
  const dash: any = { getSummary: jest.fn().mockResolvedValue({ maturities: [{ accountNo: '9', memberNo: '5', name: 'X Y', date: '2026-12-28T00:00:00Z', amount: 12000.4, kind: 'F' }, { accountNo: '10', memberNo: '6', name: null, date: '2026-12-30', amount: 500, kind: 'R' }] }) };
  const rd: any = { previewTotalInterest: jest.fn().mockResolvedValue({ fullInterestEligible: true, installmentInterest: { totalInterest: 120.5 }, openingBalanceInterest: { totalInterest: 80.25 }, totalInterest: 200.75 }) };
  const fy: any = {
    getFinancialYears: jest.fn().mockResolvedValue([{ yearCode: 7, startDate: new Date(2025, 3, 1) }, { yearCode: 6, startDate: new Date(2024, 3, 1) }]),
    getCurrentFinancialYear: jest.fn().mockResolvedValue({ yearCode: 7, startDate: new Date(2025, 3, 1) }),
  };
  const t = new KovaDepositTools(reg(), balances, utilities, insurance, dash, rd, fy);

  it('member_balance shows assets and loans as positive amounts with a clear type', async () => {
    const r: any = await t.memberBalance().run({ memberNumber: '610031521' }, ctx);
    expect(r.rows).toEqual([{ head: 'Share Amount', type: 'Asset', balance: 1000.46 }, { head: 'Regular Loan', type: 'Loan (owed)', balance: 400 }]);
    expect(r.summary).toContain('net 1100.5');
  });
  it('deposit_accounts lists FD, RD or SB accounts of one member', async () => {
    const tool = t.depositAccounts();
    expect(tool.parameters.kind.enum).toEqual(['FD', 'RD', 'SB']);
    const r: any = await tool.run({ memberNumber: '610031521', kind: 'rd' }, ctx);
    expect(utilities.getFdRdSbAccounts).toHaveBeenCalledWith(610031521, 'RD');
    expect(r.rows[0]).toEqual({ accountNo: 7, certNo: 'C1', amount: 5000.5, depDate: '2025-04-01' });
  });
  it('deposit_accounts can list fixed deposits too', async () => {
    await t.depositAccounts().run({ memberNumber: '610031521', kind: 'FD' }, ctx);
    expect(utilities.getFdRdSbAccounts).toHaveBeenLastCalledWith(610031521, 'FD');
  });
  it('maturities_due names FD or RD and totals the amount', async () => {
    const r: any = await t.maturitiesDue().run({}, ctx);
    expect(r.rows.map((x: any) => x.kind)).toEqual(['FD', 'RD']);
    expect(r.rows[0]).toMatchObject({ date: '2026-12-28', amount: 12000.4 });
    expect(r.summary).toContain('12500.4');
  });
  it('rd_interest_preview uses the current year by default and the asked year when given', async () => {
    const a: any = await t.rdInterestPreview().run({ memberNumber: '610031521' }, ctx);
    expect(rd.previewTotalInterest).toHaveBeenLastCalledWith('610031521', 7);
    expect(a.title).toContain('2025-26');
    expect(a.rows.map((x: any) => x.value)).toEqual(['Yes', 120.5, 80.25, 200.75]);
    await t.rdInterestPreview().run({ memberNumber: '610031521', financialYear: '2024-25' }, ctx);
    expect(rd.previewTotalInterest).toHaveBeenLastCalledWith('610031521', 6);
    await expect(t.rdInterestPreview().run({ memberNumber: '610031521', financialYear: '1999-00' }, ctx)).rejects.toThrow(/no financial year/);
    expect(t.rdInterestPreview().requiredActions).toEqual(['RD_INTEREST', 'FIN_YEAR_CLOSING']);
  });
  it('group_insurance_status needs the Group Insurance right and lists each year', async () => {
    const tool = t.groupInsuranceStatus();
    expect(tool.requiredActions).toEqual(['GROUP_INSURANCE']);
    const r: any = await tool.run({}, ctx);
    expect(r.rows.map((x: any) => x.run)).toEqual(['POSTED', 'Not posted']);
  });
});

describe('Kova society tools (ES-1195)', () => {
  const dashboard: any = {
    getSummary: jest.fn().mockResolvedValue({ deposits: { fixedRecurring: { count: 3, amount: 900 }, savings: null, shares: 5000, compulsory: 2000 }, applications: { pending: { count: 2, amount: 100 }, sanctioned: { count: 1, amount: 50 }, disbursedThisMonth: { count: 0, amount: 0 } }, members: { newThisMonth: 4, newLastMonth: 6 }, demand: { members: 10, demand: 1000, paidMembers: 7, recovered: 800 }, generatedAt: '2026-12-19T10:00:00Z' }),
    getCashTrend: jest.fn().mockResolvedValue([{ date: '2026-12-18', opening: 100, receipts: 50, payments: 20, closing: 130 }]),
  };
  const notices: any = { findAll: jest.fn().mockResolvedValue([{ title: 'Holiday', message: 'x'.repeat(500), type: 'INFO', isImportant: true, postedBy: 'admin', createdAt: '2026-12-01T00:00:00Z' }]) };
  const calendar: any = { upcoming: jest.fn().mockResolvedValue([{ title: 'Diwali', type: 'HOLIDAY', startDate: '2026-12-25', endDate: '2026-12-25', ongoing: false, daysLeft: 6 }]) };
  const years: any = { getFinancialYears: jest.fn().mockResolvedValue([
    { yearCode: 3, startDate: new Date('2999-04-01'), endDate: new Date('3000-03-31'), closedAt: null },
    { yearCode: 2, startDate: new Date('2000-04-01'), endDate: new Date('2999-03-31'), closedAt: null },
    { yearCode: 1, startDate: new Date('1999-04-01'), endDate: new Date('2000-03-31'), closedAt: new Date('2000-04-10') },
    { yearCode: 0, startDate: new Date('1990-04-01'), endDate: new Date('1991-03-31'), closedAt: null },
  ]) };
  const t = new KovaSocietyTools(reg(), dashboard, notices, calendar, years);

  it('dashboard_summary leaves savings out when the feature is off and lists the other figures', async () => {
    const r: any = await t.dashboardSummary().run({}, ctx);
    expect(r.rows.some((x: any) => x.item === 'Savings accounts')).toBe(false);
    expect(r.rows.find((x: any) => x.item === 'Shares').amount).toBe(5000);
  });
  it('cash_trend keeps the day count within 1..31 and defaults to 7', async () => {
    await t.cashTrend().run({}, ctx);
    expect(dashboard.getCashTrend).toHaveBeenLastCalledWith(7);
    await t.cashTrend().run({ days: 500 }, ctx);
    expect(dashboard.getCashTrend).toHaveBeenLastCalledWith(31);
  });
  it('notices asks as the signed-in user, never as an administrator, and shortens long messages', async () => {
    const r: any = await t.noticeBoard().run({}, ctx);
    expect(notices.findAll).toHaveBeenCalledWith({ username: 'u', isAdmin: false });
    expect(r.rows[0].message.length).toBe(300);
  });
  it('calendar_upcoming uses the staff view without the manager-only extras', async () => {
    const r: any = await t.calendarUpcoming().run({ days: 30 }, ctx);
    expect(calendar.upcoming).toHaveBeenCalledWith(30, false);
    expect(r.rows[0]).toMatchObject({ title: 'Diwali', left: 6 });
  });
  it('financial_year_status is administrator-only and labels each year', async () => {
    const tool = t.financialYearStatus();
    expect(tool.adminOnly).toBe(true);
    const r: any = await tool.run({}, ctx);
    expect(r.rows.map((x: any) => x.status)).toEqual(['Upcoming', 'Current (open)', 'Closed', 'Ended, not closed yet']);
    expect(r.summary).toContain('Current year: 2');
    expect(r.summary).toContain('1 ended year(s) not closed yet');
  });
  it('the registry hides an adminOnly tool from everybody who is not unrestricted', () => {
    const r = new KovaToolRegistry({} as any);
    r.register(t.financialYearStatus());
    expect(r.countFor(null)).toBe(1);
    expect(r.countFor(['FIN_YEAR_CLOSING', 'DAY_END'])).toBe(0);
  });
  it('all deposit and society tools register as read-only GETs', () => {
    const r = reg();
    for (const tool of [...[new KovaDepositTools(r, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any)].flatMap((d) => [d.memberBalance(), d.depositAccounts(), d.groupInsuranceStatus(), d.maturitiesDue(), d.rdInterestPreview()]), t.dashboardSummary(), t.cashTrend(), t.noticeBoard(), t.calendarUpcoming()]) {
      expect(() => r.register(tool)).not.toThrow();
      expect(tool.source.http).toBe('GET');
    }
  });
});
