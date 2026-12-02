import { takeHeadSnapshot, readHeadSnapshot, HEAD_BALANCES_SQL, ENSURE_SNAPSHOT_TABLE_SQL } from '../../../src/modules/admin/services/day-end-snapshot';

/** A tiny fake database: head balances per date, plus the snapshot table. */
const fakeDb = (ledgerByDate: Record<string, Array<{ code: string; head_name: string; balance: string }>>, stored: Record<string, any[]> = {}) => {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const store: Record<string, any[]> = JSON.parse(JSON.stringify(stored));
  const query = jest.fn(async (sql: string, params?: any[]) => {
    calls.push({ sql, params });
    if (sql.includes('SELECT MAX(snapshot_date)')) {
      const earlier = Object.keys(store).filter((d) => d < params![0]).sort();
      return [{ d: earlier.length ? earlier[earlier.length - 1] : null }];
    }
    if (sql.startsWith('DELETE FROM day_end_head_snapshot')) { delete store[params![0]]; return []; }
    if (sql.includes('FROM day_end_head_snapshot WHERE snapshot_date')) return store[params![0]] ?? [];
    if (sql === HEAD_BALANCES_SQL) return ledgerByDate[params![0]] ?? [];
    if (sql.startsWith('INSERT INTO day_end_head_snapshot')) {
      (store[params![0]] ||= []).push({ code: params![1], head_name: params![2], balance: params![3] });
      return [];
    }
    return [];
  });
  return { query, calls, store };
};

describe('Day-End head snapshot (ES-698)', () => {
  it('creates its table if missing, then writes one row per head for the day', async () => {
    const db = fakeDb({ '2026-08-25': [{ code: 'A1001', head_name: 'CASH', balance: '1000.00' }, { code: 'L1004', head_name: 'CD', balance: '-250.50' }] });
    const r = await takeHeadSnapshot(db.query, new Date('2026-08-25T00:00:00Z'), 7);
    expect(db.calls[0]!.sql).toBe(ENSURE_SNAPSHOT_TABLE_SQL);
    expect(r).toMatchObject({ date: '2026-08-25', heads: 2, total: 749.5, previousDate: null, drift: [] });
    expect(db.store['2026-08-25']).toHaveLength(2);
    expect(db.store['2026-08-25']![0]).toMatchObject({ code: 'A1001', balance: 1000 });
  });

  it('a re-run for the same day replaces the rows instead of doubling them', async () => {
    const db = fakeDb({ '2026-08-25': [{ code: 'A1001', head_name: 'CASH', balance: '5' }] });
    await takeHeadSnapshot(db.query, '2026-08-25', 1);
    await takeHeadSnapshot(db.query, '2026-08-25', 2);
    expect(db.store['2026-08-25']).toHaveLength(1);
  });

  it('reports no drift when the previous day still recalculates to what was saved', async () => {
    const db = fakeDb(
      { '2026-08-24': [{ code: 'A1001', head_name: 'CASH', balance: '900.00' }], '2026-08-25': [{ code: 'A1001', head_name: 'CASH', balance: '1000.00' }] },
      { '2026-08-24': [{ code: 'A1001', head_name: 'CASH', balance: '900' }] },
    );
    const r = await takeHeadSnapshot(db.query, '2026-08-25');
    expect(r.previousDate).toBe('2026-08-24');
    expect(r.drift).toEqual([]);
  });

  it('flags a head whose closed day was changed afterwards (backdated posting)', async () => {
    const db = fakeDb(
      {
        '2026-08-24': [{ code: 'A1001', head_name: 'CASH', balance: '950.00' }, { code: 'L1004', head_name: 'CD', balance: '10.00' }],
        '2026-08-25': [{ code: 'A1001', head_name: 'CASH', balance: '1000.00' }],
      },
      { '2026-08-24': [{ code: 'A1001', head_name: 'CASH', balance: '900' }, { code: 'L1004', head_name: 'CD', balance: '10' }] },
    );
    const r = await takeHeadSnapshot(db.query, '2026-08-25');
    expect(r.drift).toEqual([{ code: 'A1001', headName: 'CASH', stored: 900, ledger: 950, difference: 50 }]);
  });

  it('the balance query is the head opening balance plus debits minus credits, legacy P/R included', () => {
    expect(HEAD_BALANCES_SQL).toContain('op_bal');
    expect(HEAD_BALANCES_SQL).toContain("IN ('DR', 'P')");
    expect(HEAD_BALANCES_SQL).toContain("IN ('CR', 'R')");
    expect(HEAD_BALANCES_SQL).toMatch(/trans_date::date <= \$1::date/);
  });

  it('reads a saved snapshot back with money rounded', async () => {
    const db = fakeDb({}, { '2026-08-25': [{ code: 'A1001', head_name: 'CASH', balance: '12.345' }] });
    expect(await readHeadSnapshot(db.query, '2026-08-25')).toEqual([{ code: 'A1001', headName: 'CASH', balance: 12.35 }]);
  });
});

describe('DayEndService.saveHeadSnapshot never stops Day-End', () => {
  const { DayEndService } = require('../../../src/modules/admin/services/day-end.service');
  const build = () => new DayEndService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any);

  it('rolls back to the savepoint and reports skipped when the snapshot fails', async () => {
    const seen: string[] = [];
    const runner = { query: jest.fn(async (sql: string) => { seen.push(sql.slice(0, 40)); if (sql.includes('CREATE TABLE')) throw new Error('boom'); return []; }) };
    const r = await (build() as any).saveHeadSnapshot(runner, new Date('2026-08-25T00:00:00Z'), 1);
    expect(r).toMatchObject({ skipped: true, message: 'boom' });
    expect(seen[0]).toBe('SAVEPOINT head_snapshot');
    expect(seen[seen.length - 1]).toBe('ROLLBACK TO SAVEPOINT head_snapshot');
  });

  it('releases the savepoint and returns the result when it works', async () => {
    const runner = { query: jest.fn(async (sql: string) => (sql.includes('MAX(snapshot_date)') ? [{ d: null }] : [])) };
    const r = await (build() as any).saveHeadSnapshot(runner, '2026-08-25', 1);
    expect(r).toMatchObject({ date: '2026-08-25', heads: 0, drift: [] });
    expect(runner.query.mock.calls.some((c: any[]) => c[0] === 'RELEASE SAVEPOINT head_snapshot')).toBe(true);
  });
});

describe('balance sign', () => {
  it('liability, income and reserve opening balances count as credits (negative), so the snapshot total is a trial balance', () => {
    expect(HEAD_BALANCES_SQL).toContain("h.pflag IN ('L', 'I', 'R')");
  });
});

describe('snapshot date', () => {
  const { dateText } = require('../../../src/modules/admin/services/day-end-snapshot');
  it('uses the local calendar day of a Date, never the UTC day (IST midnight is the day before in UTC)', () => {
    expect(dateText(new Date(2026, 7, 25, 0, 0, 0))).toBe('2026-08-25');
    expect(dateText(new Date(2026, 0, 1, 0, 0, 0))).toBe('2026-01-01');
  });
  it('keeps a date string as it is', () => {
    expect(dateText('2026-08-25T10:00:00Z')).toBe('2026-08-25');
  });
});
