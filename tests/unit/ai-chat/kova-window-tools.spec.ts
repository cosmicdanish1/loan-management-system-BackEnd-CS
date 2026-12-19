import { matchWindows, KovaWindowTools } from '../../../src/modules/ai-chat/tools/window-tools';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';

describe('Kova open_window (ES-1183)', () => {
  it('finds a window by its name, with loose wording', () => {
    expect(matchWindows('loan repayment', null)[0].action).toBe('LOAN_REPAYMENT');
    expect(matchWindows('day end', null).map((w) => w.action)).toContain('DAY_END');
    expect(matchWindows('member master', null)[0].action).toBe('MEMBER_MASTER');
  });
  it('only offers windows the person has the right to open', () => {
    expect(matchWindows('loan repayment', ['MEMBER_MASTER'])).toEqual([]);
    expect(matchWindows('loan repayment', ['LOAN_REPAYMENT'])[0].action).toBe('LOAN_REPAYMENT');
  });
  it('returns nothing for words that match no window', () => {
    expect(matchWindows('weather forecast', null)).toEqual([]);
    expect(matchWindows('', null)).toEqual([]);
  });
  it('the tool hands back Open buttons and never opens anything; no match asks again', async () => {
    const t = new KovaWindowTools(new KovaToolRegistry({} as any)).openWindow();
    const r: any = await t.run({ windowName: 'day end' }, { userId: 1, userText: 'open day end', allowed: null });
    expect(r.openActions.length).toBeGreaterThan(0);
    await expect(t.run({ windowName: 'zzzz qqqq' }, { userId: 1, userText: '', allowed: null })).rejects.toThrow(/could not find/);
    expect(t.readOnly).toBe(true);
  });
});

describe('Kova tool services are reachable from AiChatModule (ES-1183)', () => {
  // A service a tool injects must be exported by the module AiChatModule imports, or Nest cannot start the server.
  it('every injected service is exported by its module', () => {
    const { LoanV2Module } = require('../../../src/modules/loan/loan-v2.module');
    const { ReportV2Module } = require('../../../src/modules/report/report-v2.module');
    const { CashBookModule } = require('../../../src/modules/cashbook/cashbook.module');
    const { DayBookModule } = require('../../../src/modules/daybook/daybook.module');
    const { MemberLedgerModule } = require('../../../src/modules/member-ledger/member-ledger.module');
    const { SearchModule } = require('../../../src/modules/search/search.module');
    const names = (m: any) => (Reflect.getMetadata('exports', m) || []).map((x: any) => x?.name);
    expect(names(LoanV2Module)).toEqual(expect.arrayContaining(['LoanQueryService', 'LoanPositionService', 'LoanRepaymentService']));
    expect(names(ReportV2Module)).toContain('LoanReportsService');
    expect(names(CashBookModule)).toContain('CashBookService');
    expect(names(DayBookModule)).toContain('DayBookService');
    expect(names(MemberLedgerModule)).toContain('MemberLedgerService');
    expect(names(SearchModule)).toContain('SearchService');
    expect(names(require('../../../src/modules/rd/rd.module').RdModule)).toContain('RdInterestCalculationService');
    expect(names(require('../../../src/modules/admin/admin.module').AdminModule)).toContain('FinancialYearService');
    expect(names(require('../../../src/modules/member/member-v2.module').MemberV2Module)).toContain('MemberBalanceService');
    expect(names(require('../../../src/modules/utilities/utilities.module').UtilitiesModule)).toContain('UtilitiesService');
    expect(names(require('../../../src/modules/group-insurance/group-insurance.module').GroupInsuranceModule)).toContain('GroupInsuranceService');
    expect(names(require('../../../src/modules/notice/notice.module').NoticeModule)).toEqual(expect.arrayContaining(['NoticeService', 'DashboardSummaryService']));
    expect(names(require('../../../src/modules/society-calendar/society-calendar.module').SocietyCalendarModule)).toContain('SocietyCalendarService');
  });
});
