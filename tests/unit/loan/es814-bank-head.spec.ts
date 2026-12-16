// ES-814 / ES-826: the bank head rule is one strict test (type BANK or the A1007 "current account with bank" group).
import { assertBankHead } from '../../../src/modules/loan/services-v2/loan-pending-voucher.util';

const sqlOf = async (code: string, rows: any[]) => {
  const run: any = { query: jest.fn(async () => rows) };
  const r = assertBankHead(run, code);
  return { run, r };
};

describe('ES-814 assertBankHead', () => {
  it('asks only for headtype BANK or parent A1007, not for a name that contains BANK or ACCOUNT', async () => {
    const { run, r } = await sqlOf('A1010', [{ x: 1 }]);
    await r;
    const sql: string = run.query.mock.calls[0][0];
    expect(sql).toMatch(/headtype/);
    expect(sql).toMatch(/parent_code/);
    expect(sql).toMatch(/A1007/);
    expect(sql).not.toMatch(/LIKE/i);
  });
  it('refuses a fixed-deposit or investment head, a loan head and an unknown code with a clear message', async () => {
    for (const code of ['A1052', 'A1004', 'A1047', 'E1001', 'ZZZ9999']) {
      const { r } = await sqlOf(code, []);
      await expect(r).rejects.toThrow(`${code} is not a bank account head.`);
    }
  });
  it('accepts a bank head and trims the code', async () => {
    const { run, r } = await sqlOf(' A1051 ', [{ x: 1 }]);
    await expect(r).resolves.toBeUndefined();
    expect(run.query.mock.calls[0][1]).toEqual(['A1051']);
  });
  it('a blank code is refused', async () => {
    const { r } = await sqlOf('  ', []);
    await expect(r).rejects.toThrow(/bank head code/);
  });
});
