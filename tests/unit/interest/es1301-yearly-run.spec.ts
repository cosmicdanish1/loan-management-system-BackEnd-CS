import { InterestService } from '../../../src/modules/interest/interest.service';
import { RdFinancialYearClosingService } from '../../../src/modules/rd/services/rd-financial-year-closing.service';
import { postRdCdInterest } from '../../../src/modules/rd/rd-cd-receipt';

// ES-1301: the yearly posting runs in the background, one at a time, with progress, and keeps the common lock order
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe('Yearly fund posting in the background (ES-1301)', () => {
  const svc = (work: () => Promise<any>) => {
    const s: any = Object.create(InterestService.prototype);
    Object.assign(s, { yearlyRun: null, logger: { error: jest.fn() }, rdClosing: { getClosingProgress: () => ({ total: 9, done: 4, failed: 1 }) }, processYearlyFundProcess: jest.fn(work) });
    return s as InterestService;
  };
  const res = { totalMembers: 9, totalInterestAmount: 5, voucherNumber: 'PER MEMBER', memberCalculations: [1, 2] };

  it('answers while it is running, refuses a second start, then gives the totals without the member rows', async () => {
    const g = gate(); const s = svc(async () => { await g.p; return res; });
    expect(s.yearlyFundStatus()).toEqual({ state: 'idle' });
    expect(await s.startYearlyFund({} as any, 'bob', 5)).toMatchObject({ state: 'running', by: 'bob', members: { total: 9, done: 4, failed: 1 } });
    await expect(s.startYearlyFund({} as any, 'amy', 5)).rejects.toThrow(/already running \(started by bob\)/);
    await expect(s.runYearlyFund({} as any, 'amy')).rejects.toThrow(/already running/);
    g.open(); await new Promise((r) => setImmediate(r));
    const end: any = s.yearlyFundStatus();
    expect(end).toMatchObject({ state: 'done', result: { totalMembers: 9, totalInterestAmount: 5 } });
    expect(end.result.memberCalculations).toBeUndefined();
  });
  it('a refusal in the first moments is the answer, and the next start is free', async () => {
    let bad = true; const s = svc(async () => { if (bad) throw new Error('has not ended'); return res; });
    await expect(s.startYearlyFund({} as any, 'bob', 50)).rejects.toThrow('has not ended');
    bad = false; expect(await s.startYearlyFund({} as any, 'bob', 50)).toMatchObject({ state: 'done' });
  });
});

describe('Year closing run (ES-1301)', () => {
  const mk = (close: (m: string) => Promise<any>) => {
    const query = jest.fn(async (sql: string) => (/end_date/.test(sql) ? [{ d: '2020-03-31' }] : /DISTINCT mbno/.test(sql) ? [{ mbno: '1' }, { mbno: '2' }, { mbno: '3' }] : [{ d: '2026-01-01', working_date: '2026-01-01' }]));
    const s: any = new RdFinancialYearClosingService({ query } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    s.closeMemberYear = jest.fn(close); s.logger = { warn: jest.fn(), log: jest.fn() };
    return s;
  };
  it('counts the members, tries a deadlocked member again and refuses a second run until it is over', async () => {
    const g = gate(); let hit = 0;
    const s = mk(async (m) => { if (m === '1' && !hit++) throw Object.assign(new Error('x'), { code: '40P01' }); if (m === '2') throw new Error('no'); if (m === '3') await g.p; return { mbno: m }; });
    const run = s.closeFinancialYear(1, 'bob');
    while ((s.getClosingProgress()?.done ?? 0) < 2) await new Promise((r) => setTimeout(r, 5));
    expect(s.getClosingProgress()).toMatchObject({ total: 3, done: 2, failed: 1, running: true, by: 'bob' });
    await expect(s.closeFinancialYear(1, 'amy')).rejects.toThrow(/already running \(started by bob\): 2 of 3/);
    g.open(); const r = await run;
    expect(r.succeeded).toHaveLength(2); expect(r.failed).toEqual([{ mbno: '2', error: 'no' }]);
    expect(s.getClosingProgress()).toMatchObject({ done: 3, running: false });
    await expect(s.closeFinancialYear(1, 'amy')).resolves.toBeDefined();
  });
});

describe('RD/CD interest posting (ES-1301)', () => {
  it('takes the shared id locks before the balance row', async () => {
    const seen: string[] = [];
    const qr: any = { query: jest.fn(async (sql: string, p?: any[]) => {
      if (/pg_advisory_xact_lock/.test(sql)) seen.push(`lock ${p?.[0]}`);
      if (/UPDATE member_balances/.test(sql)) { seen.push('balance'); return [[{ balance: 10 }], 1]; }
      if (/FROM headmaster/.test(sql)) return [{ x: 1 }];
      return /AS n/.test(sql) ? [{ n: 1 }] : [];
    }) };
    await postRdCdInterest(qr, { mbno: '1', amount: 5, date: '2027-03-31', voucherNo: 'V', text: 't', username: 'u' } as any);
    expect(seen.indexOf('lock ledger.ids')).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf('lock ledger.ids')).toBeLessThan(seen.indexOf('balance'));
  });
});
