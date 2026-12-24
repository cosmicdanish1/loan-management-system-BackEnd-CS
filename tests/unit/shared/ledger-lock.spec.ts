import { lockLedgerIds, LEDGER_ID_LOCK_KEY } from '../../../src/modules/shared/utils/ledger-lock';

// ES-445: every writer that hands out ledgerid / trans_no must take the SAME transaction-level lock first
describe('shared/ledger-lock', () => {
  it('takes the shared key as a transaction-level advisory lock, after the voucher and transaction ids (one fixed order, no deadlock)', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await lockLedgerIds({ query });
    expect(query.mock.calls.every((c) => c[0].includes('pg_advisory_xact_lock'))).toBe(true);
    expect(query.mock.calls.map((c) => c[1][0])).toEqual(['vouchers.id', 'transactions.trans_no', LEDGER_ID_LOCK_KEY]);
  });
  it('uses the same key every time, so two writers exclude each other', async () => {
    const a = jest.fn().mockResolvedValue([]);
    const b = jest.fn().mockResolvedValue([]);
    await lockLedgerIds({ query: a });
    await lockLedgerIds({ query: b });
    expect(a.mock.calls).toEqual(b.mock.calls);
  });
  it('does not swallow a database error (a failed lock must stop the posting)', async () => {
    await expect(lockLedgerIds({ query: jest.fn().mockRejectedValue(new Error('db down')) })).rejects.toThrow('db down');
  });
});
