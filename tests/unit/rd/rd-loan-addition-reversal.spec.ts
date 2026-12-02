// ES-688: reversing a loan disbursement takes back the RD addition it made, and the timeline is re-added up.
import { RdBalanceEventsService } from '../../../src/modules/rd/services/rd-balance-events.service';

describe('RdBalanceEventsService.removeLoanAddition', () => {
  const mk = (found: any[], rest: any[] = []) => {
    const calls: Array<[string, any[]]> = [];
    const qr: any = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        calls.push([sql, params]);
        if (/SELECT id, yearcode FROM rd_balance_events/.test(sql)) return found;
        if (/SELECT id, event_type, amount, resulting_balance/.test(sql)) return rest;
        return [];
      }),
    };
    return { svc: new RdBalanceEventsService({} as any, {} as any), qr, calls };
  };

  it('a loan with no RD addition removes nothing and touches nothing else', async () => {
    const t = mk([]);
    expect(await t.svc.removeLoanAddition('610033367', '889297', t.qr)).toBe(0);
    expect(t.calls).toHaveLength(1);
  });

  it('looks for the addition of that loan case only, and removes the latest one', async () => {
    const t = mk([{ id: 9, yearcode: 1 }]);
    await t.svc.removeLoanAddition('610033367', '889297', t.qr);
    expect(t.calls[0]![1]).toEqual(['610033367', 'RD shortfall withheld from loan 889297 disbursement']);
    expect(t.calls[0]![0]).toMatch(/ORDER BY id DESC LIMIT 1/);
    expect(t.calls.find(c => /DELETE FROM rd_balance_events/.test(c[0]))![1]).toEqual([9]);
  });

  it('every later balance is the running total again (withdrawals subtract, the rest add)', async () => {
    const t = mk([{ id: 2, yearcode: 1 }], [
      { id: 1, event_type: 'OPENING', amount: '1000', resulting_balance: '1000' },
      { id: 3, event_type: 'OPENING_INTEREST_CREDIT', amount: '100', resulting_balance: '1600' }, // stale: included a 500 addition
      { id: 4, event_type: 'WITHDRAWAL', amount: '200', resulting_balance: '1400' },              // stale
    ]);
    expect(await t.svc.removeLoanAddition('610033367', '889297', t.qr)).toBe(1);
    const updates = t.calls.filter(c => /UPDATE rd_balance_events SET resulting_balance/.test(c[0])).map(c => c[1]);
    expect(updates).toEqual([[1100, 3], [900, 4]]);
  });

  it('a timeline that is already right is not rewritten', async () => {
    const t = mk([{ id: 2, yearcode: 1 }], [{ id: 1, event_type: 'OPENING', amount: '1000', resulting_balance: '1000' }]);
    await t.svc.removeLoanAddition('610033367', '889297', t.qr);
    expect(t.calls.some(c => /UPDATE rd_balance_events/.test(c[0]))).toBe(false);
  });
});
