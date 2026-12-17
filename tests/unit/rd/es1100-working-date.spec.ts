import { RdInterestCalculationService } from '../../../src/modules/rd/services/rd-interest-calculation.service';
import { RD_RULE_DEFAULTS } from '../../../src/modules/rd/rd-business-rules';

// ES-1100: the skipped-month judgement uses the Day-End working date, not the server clock (which is years later here).
describe('ES-1100 RD skipped months follow the working date', () => {
  const mk = (workingDate: string | null) => {
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        if (/FROM getworkingdate/.test(sql)) return workingDate ? [{ d: workingDate }] : [];
        if (/FROM yearend/.test(sql)) return [{ s: '2020-04-01', e: '2021-03-31', end_date: '2021-03-31' }];
        if (/AS opening/.test(sql)) return [{ opening: 0 }];
        if (/FROM ledger l/.test(sql)) return [{ d: '2020-04-13', amt: 200, t: 'CR' }, { d: '2020-05-12', amt: 200, t: 'CR' }];
        return [];
      }),
    };
    const rules: any = {
      getRule: jest.fn(async (k: string) => (k === 'RULE_RD_COUNT_SKIPPED_MONTHS_AS_MISSED' ? true : (RD_RULE_DEFAULTS as any)[k])),
      getAllRules: jest.fn(async () => ({ ...RD_RULE_DEFAULTS, RULE_RD_COUNT_SKIPPED_MONTHS_AS_MISSED: true })),
    };
    return new RdInterestCalculationService(ds, rules, {} as any) as any;
  };

  it('a working date still inside the paid months leaves nothing missed', async () => {
    const ev = await mk('2020-05-31').evaluatePattern('5', 1);
    expect(ev.totalStillMissing).toBe(0);
  });

  it('only the months up to the working date are missed (June and July, not the rest of the year)', async () => {
    const ev = await mk('2020-07-15').evaluatePattern('5', 1);
    expect(ev.totalStillMissing).toBe(2);
  });

  it('the current financial year start follows the working date', async () => {
    expect(await mk('2026-08-26').currentFyStartYear()).toBe(2026);
    expect(await mk('2027-02-10').currentFyStartYear()).toBe(2026);
    expect(await mk('2027-04-01').currentFyStartYear()).toBe(2027);
  });
});
