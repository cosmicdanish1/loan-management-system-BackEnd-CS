import { decideShape, leadSentence, autoLineChart } from '../../../src/modules/ai-chat/tools/kova-shape';

const out = (over: any = {}): any => ({ title: 't', columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }], ...over });

describe('answer shape is decided by code', () => {
  it('one short row becomes a sentence; many rows, cards, charts or comparisons stay a table', () => {
    expect(decideShape(out()).shape).toBe('value');
    expect(decideShape(out({ rows: [{ a: 1 }, { a: 2 }] })).shape).toBe('table');
    expect(decideShape(out({ cards: [{ label: 'x', value: '1' }] })).shape).toBe('table');
    expect(decideShape(out({ compare: true })).shape).toBe('table');
    expect(decideShape(out({ columns: [1, 2, 3, 4, 5].map((n) => ({ key: `k${n}`, label: `K${n}` })), rows: [{}] })).shape).toBe('table');
    expect(decideShape(out({ rows: [] })).shape).toBe('table');
  });

  it('a tool\'s own sentence wins; otherwise the lead gives the count and the total of money columns only', () => {
    expect(leadSentence(out({ summary: 'Total 5' }), 1, 1)).toBe('Total 5');
    const t = out({ columns: [{ key: 'amount', label: 'Amount' }, { key: 'balance', label: 'Balance' }], rows: [{ amount: 10, balance: 100 }, { amount: 5.5, balance: 90 }] });
    expect(leadSentence({ ...t, summary: '2 row(s)' }, 2, 2)).toBe('2 row(s), total amount 15.5');
    expect(leadSentence(t, 2, 2)).not.toContain('balance');
    expect(leadSentence(t, 1, 2)).toContain('cover the 1 rows shown');
    expect(leadSentence(out({ rows: [] }), 0, 0)).toBeUndefined();
  });

  it('never sums a column with a blank or text value', () => {
    const t = out({ columns: [{ key: 'amount', label: 'Amount' }], rows: [{ amount: 10 }, { amount: 'n/a' }] });
    expect(leadSentence(t, 2, 2)).toBe('2 row(s)');
  });

  it('a running balance over dates becomes a line chart, only with 3 or more points', () => {
    const cols = [{ key: 'date', label: 'Date' }, { key: 'balance', label: 'Balance' }];
    const rows = [{ date: '2026-01-01', balance: 10 }, { date: '2026-01-02', balance: 20 }, { date: '2026-01-03', balance: 15 }];
    expect(autoLineChart(out({ columns: cols, rows }))?.kind).toBe('line');
    expect(autoLineChart(out({ columns: cols, rows: rows.slice(0, 2) }))).toBeUndefined();
    expect(decideShape(out({ columns: cols, rows })).chart?.points).toHaveLength(3);
  });
});
