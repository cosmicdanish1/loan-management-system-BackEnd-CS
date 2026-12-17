import { RdInterestCalculationService } from '../../../src/modules/rd/services/rd-interest-calculation.service';
import { RdRulesService } from '../../../src/modules/rd/rd-rules.service';
import { withRdMemo } from '../../../src/modules/rd/rd-memo';

// ES-1040: inside one preview batch the same query is asked once; outside a batch nothing is cached.
describe('ES-1040 RD preview memo', () => {
  const mk = () => {
    let count = 0;
    const ds: any = {
      query: jest.fn(async (sql: string) => {
        count++;
        if (/FROM yearend/.test(sql)) return [{ s: '2026-04-01', e: '2027-03-31', end_date: '2027-03-31' }];
        if (/FROM getworkingdate/.test(sql)) return [{ d: '2026-12-17' }];
        if (/AS opening/.test(sql)) return [{ opening: 1000 }];
        if (/FROM ledger l/.test(sql)) return [{ d: '2026-04-13', amt: 200, t: 'CR' }, { d: '2026-05-12', amt: 200, t: 'CR' }];
        if (/FROM rd_installment_ledger/.test(sql)) return [];
        if (/FROM system_configs/.test(sql)) return [];
        return [];
      }),
    };
    const rules = new RdRulesService(ds);
    const svc: any = new RdInterestCalculationService(ds, rules, {} as any);
    return { svc, counts: () => count };
  };
  // what previewMemberClosing asks of the calculation service for one member
  const oneMember = async (svc: any, mbno: string) => {
    const pattern = await svc.evaluatePattern(mbno, 1);
    const total = await svc.previewTotalInterest(mbno, 1);
    const both = await svc.calculateBothWays(mbno, 1);
    const again = await svc.evaluatePattern(mbno, 1);
    return { pattern, total, both, again };
  };

  it('gives the same figures with the memo and without it, with far fewer queries', async () => {
    const plain = mk(); const memo = mk();
    const a = await oneMember(plain.svc, '5');
    const b = await withRdMemo(() => oneMember(memo.svc, '5'));
    expect(JSON.parse(JSON.stringify(b))).toEqual(JSON.parse(JSON.stringify(a)));
    expect(memo.counts()).toBeLessThan(plain.counts() / 3);
  });

  it('two members in one batch read the rules and the year bounds only once', async () => {
    const t = mk();
    await withRdMemo(async () => { await oneMember(t.svc, '5'); });
    const one = t.counts();
    const t2 = mk();
    await withRdMemo(async () => { await Promise.all([oneMember(t2.svc, '5'), oneMember(t2.svc, '6')]); });
    // the second member only adds its own ledger / instalment queries, not the rules or year bounds again
    expect(t2.counts() - one).toBeLessThan(one);
  });

  it('nothing is remembered between batches (a later call reads fresh data)', async () => {
    const t = mk();
    await withRdMemo(() => t.svc.loadLedgerInputs('5', 1));
    const before = t.counts();
    await withRdMemo(() => t.svc.loadLedgerInputs('5', 1));
    expect(t.counts()).toBeGreaterThan(before);
  });

  it('a page prefetch gives the same figures as member-by-member and asks one query per kind for the whole page', async () => {
    const data: Record<string, { opening: number; moves: Array<{ d: string; amt: number }> }> = {
      '5': { opening: 1000, moves: [{ d: '2026-04-13', amt: 200 }, { d: '2026-05-12', amt: 200 }] },
      '6': { opening: 0, moves: [{ d: '2026-06-02', amt: 500 }] },
      '7': { opening: 4000, moves: [] },
    };
    let count = 0;
    const ds: any = {
      query: jest.fn(async (sql: string, p?: any[]) => {
        count++;
        if (/FROM yearend/.test(sql)) return [{ s: '2026-04-01', e: '2027-03-31', end_date: '2027-03-31' }];
        if (/FROM getworkingdate/.test(sql)) return [{ d: '2026-12-17' }];
        if (/unnest\(/.test(sql)) return (p![0] as string[]).map((k) => ({ m: k, opening: data[k].opening }));
        if (/AS opening/.test(sql)) return [{ opening: data[String(p![0])].opening }];
        if (/FROM ledger l/.test(sql)) {
          const ks = Array.isArray(p![0]) ? (p![0] as string[]) : [String(p![0])];
          return ks.flatMap((k) => data[k].moves.map((m) => ({ m: k, d: m.d, amt: m.amt, t: 'CR' })));
        }
        return [];
      }),
    };
    const svc: any = new RdInterestCalculationService(ds, new RdRulesService(ds), {} as any);
    const figures = async (k: string) => JSON.parse(JSON.stringify([await svc.evaluatePattern(k, 1), await svc.previewTotalInterest(k, 1), await svc.calculateBothWays(k, 1)]));
    const plain = [await figures('5'), await figures('6'), await figures('7')];
    count = 0;
    const paged = await withRdMemo(async () => {
      await svc.prefetchPage(['5', '6', '7'], 1);
      return [await figures('5'), await figures('6'), await figures('7')];
    });
    expect(paged).toEqual(plain);
    expect(count).toBeLessThan(25); // the page, not 3 members x dozens
  });
});
