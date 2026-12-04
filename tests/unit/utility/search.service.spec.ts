import { BadRequestException } from '@nestjs/common';
import { SearchService } from '../../../src/modules/utility/services/search.service';
import { SearchEntityType } from '../../../src/modules/utility/dto/search.dto';

// ES-760: members, loans and transactions are read from member_master, loan_master and ledger with plain SQL.
// Every query goes through one shared manager, so the test can read the SQL and the values it was sent.
const build = (rowsFor: (sql: string) => any[] = (sql) => (/COUNT\(\*\)/.test(sql) ? [{ n: 0 }] : [])) => {
  const query = jest.fn(async (sql: string, _args?: any[]) => rowsFor(sql));
  const repo: any = { manager: { query }, createQueryBuilder: jest.fn() };
  const deposits: any = { manager: { query }, createQueryBuilder: jest.fn(() => { throw new Error('deposits are on hold and not searched here'); }) };
  return { svc: new SearchService(repo, repo, deposits, repo), query };
};
const sqls = (q: jest.Mock) => q.mock.calls.map((c) => String(c[0]));

describe('utility SearchService reads the real tables (ES-760)', () => {
  it('searchTransactions reads the ledger and never the old transactions table', async () => {
    const { svc, query } = build();
    await svc.searchTransactions({ limit: 5 } as any);
    expect(sqls(query).every((s) => /FROM ledger/.test(s) && !/\btransactions\b/.test(s))).toBe(true);
    expect(sqls(query)[1]).toMatch(/LIMIT 5 OFFSET 0/);
  });
  it('a number searches member and voucher number; text searches voucher and narration', async () => {
    const a = build(); await a.svc.searchTransactions({ query: '610000040' } as any);
    expect(sqls(a.query)[0]).toMatch(/mbno = \$1::numeric OR receipt_vchr_no = \$1::text/);
    expect(a.query.mock.calls[0][1]).toEqual(['610000040']);
    const b = build(); await b.svc.searchTransactions({ query: 'cash' } as any);
    expect(sqls(b.query)[0]).toMatch(/receipt_vchr_no ILIKE \$1 OR narration ILIKE \$1/);
    expect(b.query.mock.calls[0][1]).toEqual(['%cash%']);
  });
  it('filters are bound as parameters, never put into the SQL text', async () => {
    const { svc, query } = build();
    await svc.searchTransactions({ memberNumber: '5', amountFrom: 10, amountTo: 99, dateFrom: '2026-04-01', dateTo: '2026-04-30' } as any);
    expect(query.mock.calls[0][1]).toEqual(['5', 10, 99, '2026-04-01', '2026-04-30']);
    expect(sqls(query)[0]).not.toMatch(/2026|99/);
  });
  it('a member number that is not a number is 400', async () => {
    await expect(build().svc.searchTransactions({ memberNumber: "1' OR 1=1" } as any)).rejects.toThrow(BadRequestException);
  });
  it('page and limit are cleaned: junk gives the defaults, limit is at most 100', async () => {
    const { svc, query } = build(); await svc.searchTransactions({ page: -3, limit: 100000 } as any);
    expect(sqls(query)[1]).toMatch(/LIMIT 100 OFFSET 0/);
    const b = build(); await b.svc.searchTransactions({ page: 'x', limit: 'y' } as any);
    expect(sqls(b.query)[1]).toMatch(/LIMIT 10 OFFSET 0/);
  });
  it('searchMembers reads member_master and searchLoans reads loan_master', async () => {
    const m = build(); await m.svc.searchMembers({ query: 'ram' } as any);
    expect(sqls(m.query).every((s) => /FROM member_master/.test(s))).toBe(true);
    const l = build(); await l.svc.searchLoans({ loanType: 'EL' } as any);
    expect(sqls(l.query).every((s) => /FROM loan_master/.test(s))).toBe(true);
    expect(l.query.mock.calls[0][1]).toEqual(['EL']);
  });
  it('returns the page shape with totalPages', async () => {
    const { svc } = build((s) => (/COUNT\(\*\)/.test(s) ? [{ n: 25 }] : [{ memberNumber: 1 }]));
    expect(await svc.searchMembers({ page: 2, limit: 10 } as any)).toEqual({ data: [{ memberNumber: 1 }], total: 25, page: 2, limit: 10, totalPages: 3 });
  });
  it('globalSearch with ALL answers from members, loans and transactions and sums the totals', async () => {
    const { svc } = build((s) => (/COUNT\(\*\)/.test(s) ? [{ n: 2 }] : []));
    const spy = jest.spyOn(svc, 'searchDeposits').mockResolvedValue({ data: [], total: 0, page: 1, limit: 10, totalPages: 0 });
    const r = await svc.globalSearch({ query: 'a', entityType: SearchEntityType.ALL } as any);
    expect(r.members.total + r.loans.total + r.transactions.total).toBe(6);
    expect(r.totalResults).toBe(6);
    expect(spy).toHaveBeenCalled();
  });
  it('globalSearch with MEMBER runs only the member lookup', async () => {
    const { svc, query } = build();
    await svc.globalSearch({ query: 'a', entityType: SearchEntityType.MEMBER } as any);
    expect(sqls(query).every((s) => /member_master/.test(s))).toBe(true);
  });
});
