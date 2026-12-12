import { RdInterestCalculationService } from '../../../src/modules/rd/services/rd-interest-calculation.service';
import { RD_RULE_DEFAULTS } from '../../../src/modules/rd/rd-business-rules';

describe('ES-918 skipped months count as missed (switchable rule)', () => {
  // deposits of 200 in April, May and August only; "today" is far enough into the year that June, July are past
  const mk = (countSkipped: boolean) => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM yearend/.test(sql)) return [{ s: '2020-04-01', e: '2021-03-31', end_date: '2021-03-31' }];
        if (/AS opening/.test(sql)) return [{ opening: 0 }];
        if (/FROM ledger l/.test(sql)) return [{ d: '2020-04-13', amt: 200, t: 'CR' }, { d: '2020-05-12', amt: 200, t: 'CR' }, { d: '2020-08-11', amt: 200, t: 'CR' }];
        return [];
      }),
    };
    const rules: any = {
      getRule: jest.fn(async (k: string) => (k === 'RULE_RD_COUNT_SKIPPED_MONTHS_AS_MISSED' ? countSkipped : (RD_RULE_DEFAULTS as any)[k])),
      getAllRules: jest.fn(async () => ({ ...RD_RULE_DEFAULTS, RULE_RD_COUNT_SKIPPED_MONTHS_AS_MISSED: countSkipped })),
    };
    const svc: any = new RdInterestCalculationService(ds, rules, {} as any);
    return svc;
  };
  it('with the rule ON the skipped months are judged and the member is not fully regular', async () => {
    const ev = await mk(true).evaluatePattern('5', 1);
    expect(ev.totalStillMissing).toBeGreaterThanOrEqual(2); // June and July (and later months up to today)
    expect(ev.autoEligibleFullInterest).toBe(false);
  });
  it('with the rule OFF only the paid months are judged (earlier behaviour)', async () => {
    const ev = await mk(false).evaluatePattern('5', 1);
    expect(ev.totalStillMissing).toBe(0);
    expect(ev.autoEligibleFullInterest).toBe(true);
  });
  it('the default is ON', () => {
    expect(RD_RULE_DEFAULTS.RULE_RD_COUNT_SKIPPED_MONTHS_AS_MISSED).toBe(true);
  });
});
