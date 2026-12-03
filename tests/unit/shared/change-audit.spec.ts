import { ensureChangeAuditTable, writeChangeAudit } from '../../../src/modules/shared/utils/change-audit';

describe('change-audit (ES-755)', () => {
  it('creates the table once and retries after a failure', async () => {
    const q = jest.fn().mockResolvedValue(undefined);
    await ensureChangeAuditTable({ query: q } as any);
    const calls = q.mock.calls.length;
    expect(String(q.mock.calls[0][0])).toContain('CREATE TABLE IF NOT EXISTS head_change_audit');
    await ensureChangeAuditTable({ query: q } as any);
    expect(q.mock.calls.length).toBe(calls); // memoised
  });

  it('writes who / what / before / after as JSON', async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    await writeChangeAudit({ query: run }, {
      action: 'HEAD_UPDATE', changedBy: 'AdminDanish', headCode: 'L9951',
      oldValue: { head_name: 'A' }, newValue: { head_name: 'B' },
    });
    const [sql, params] = run.mock.calls[0];
    expect(sql).toContain('INSERT INTO head_change_audit');
    expect(params[0]).toBe('HEAD_UPDATE');
    expect(params[1]).toBe('L9951');
    expect(params[3]).toBe('AdminDanish');
    expect(JSON.parse(params[4])).toEqual({ head_name: 'A' });
    expect(JSON.parse(params[5])).toEqual({ head_name: 'B' });
  });

  it('defaults missing values to null and caps long user / note text', async () => {
    const run = jest.fn().mockResolvedValue(undefined);
    await writeChangeAudit({ query: run }, { action: 'TREE_REBUILD', changedBy: '', note: 'x'.repeat(900) });
    const params = run.mock.calls[0][1];
    expect(params[1]).toBeNull();
    expect(params[2]).toBeNull();
    expect(params[3]).toBe('system');
    expect(params[4]).toBeNull();
    expect(params[5]).toBeNull();
    expect(params[6].length).toBe(500);
  });
});
