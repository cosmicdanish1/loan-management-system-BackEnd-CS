import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FinancialYearService } from '../../../src/modules/admin/services/financial-year.service';

const fy = (o: any = {}) => ({ yearCode: 5, startDate: new Date('2026-04-01'), endDate: new Date('2027-03-31'), closedAt: null, ...o });

function mk(opts: { current?: any; found?: any; overlap?: any; last?: any[]; q?: (sql: string, params?: any[]) => any } = {}) {
  const qb: any = { where: jest.fn().mockReturnThis(), getOne: jest.fn() };
  const repo: any = {
    find: jest.fn().mockResolvedValue(opts.last ?? []), findOne: jest.fn().mockResolvedValue(opts.found === undefined ? fy() : opts.found),
    create: jest.fn((x) => x), save: jest.fn(async (x) => x), update: jest.fn(), delete: jest.fn(),
    createQueryBuilder: jest.fn(() => qb),
  };
  qb.getOne.mockImplementation(async () => (qb.where.mock.calls.some((c: any[]) => /:now/.test(c[0])) ? (opts.current ?? null) : (opts.overlap ?? null)));
  const calls: any[] = [];
  const route = opts.q ?? (() => []);
  const run = jest.fn(async (sql: string, params?: any[]) => { calls.push([sql, params]); return route(sql, params) ?? []; });
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: run };
  const ds: any = { query: run, createQueryRunner: jest.fn(() => qr) };
  return { svc: new FinancialYearService(repo, ds), repo, qr, ds, calls };
}

describe('financial-year/createFinancialYear', () => {
  it('rejects invalid dates', async () => { await expect(mk().svc.createFinancialYear('x', '2027-03-31', 'u')).rejects.toThrow(/valid dates/); });
  it('rejects start on or after end', async () => {
    await expect(mk().svc.createFinancialYear('2027-03-31', '2026-04-01', 'u')).rejects.toThrow(/before end/);
    await expect(mk().svc.createFinancialYear('2026-04-01', '2026-04-01', 'u')).rejects.toThrow(/before end/);
  });
  it('rejects an overlapping period and names the clashing year', async () => {
    await expect(mk({ overlap: fy({ yearCode: 4 }) }).svc.createFinancialYear('2026-01-01', '2026-12-31', 'u')).rejects.toThrow(/overlaps with existing Financial Year 4/);
  });
  it('numbers the new year after the last one, starting at 1', async () => {
    const a = mk({ last: [{ yearCode: 9 }] }); await a.svc.createFinancialYear('2026-04-01', '2027-03-31', 'u');
    expect(a.repo.create.mock.calls[0][0].yearCode).toBe(10);
    const b = mk(); await b.svc.createFinancialYear('2026-04-01', '2027-03-31', 'u');
    expect(b.repo.create.mock.calls[0][0].yearCode).toBe(1);
  });
  it('a period longer than one year (or only a few days) is not accepted as a financial year', async () => {
    await expect(mk().svc.createFinancialYear('2026-04-01', '2036-03-31', 'u')).rejects.toThrow(BadRequestException);
  });
});

describe('financial year continuity and year-end year code (ES-775, ES-771)', () => {
  it('after the first year a new year must be a full year that starts the day after the last one ends', async () => {
    const last = [{ yearCode: 3, endDate: new Date('2027-03-31') }];
    await expect(mk({ last }).svc.createFinancialYear('2027-04-01', '2027-04-30', 'u')).rejects.toThrow(/full year/);
    await expect(mk({ last }).svc.createFinancialYear('2028-04-01', '2029-03-31', 'u')).rejects.toThrow(/must start on 2027-04-01/);
    await expect(mk({ last }).svc.createFinancialYear('2027-04-01', '2028-03-31', 'u')).resolves.toBeDefined();
  });
  it('P&L year end works on the year it is told to (ES-969), and an unknown year is refused', async () => {
    await expect(mk({ current: fy(), found: null }).svc.performPLYearEndProcess('u', 99)).rejects.toThrow(NotFoundException);
  });
});

describe('financial-year/get / close / delete', () => {
  it('getFinancialYear 404', async () => { await expect(mk({ found: null }).svc.getFinancialYear(9)).rejects.toThrow(NotFoundException); });
  it('close: ES-876 a year can only be closed by P&L Year End (nothing is stamped here)', async () => {
    const t = mk(); await expect(t.svc.closeFinancialYear(5, 'u')).rejects.toThrow(/P&L Year End/);
    expect(t.calls.some((c) => /closed_at/.test(c[0]))).toBe(false); expect(t.repo.update).not.toHaveBeenCalled();
  });
  it('close: refuses an already closed year', async () => {
    await expect(mk({ found: fy({ closedAt: new Date() }) }).svc.closeFinancialYear(5, 'u')).rejects.toThrow(/already closed/);
  });
  it('delete: refuses a closed year', async () => {
    await expect(mk({ found: fy({ closedAt: new Date() }) }).svc.deleteFinancialYear(5)).rejects.toThrow(/closed and cannot be deleted/);
  });
  it('delete: refuses archived years unless forced', async () => {
    const t = mk({ q: (sql) => (/COUNT/.test(sql) ? [{ cnt: '3' }] : []) });
    await expect(t.svc.deleteFinancialYear(5)).rejects.toThrow(/force=true/); expect(t.calls.some((c) => /DELETE/.test(c[0]))).toBe(false);
  });
  it('delete with force removes archive rows and the year in one locked transaction (ES-459)', async () => {
    const t = mk({ q: (sql) => (/COUNT/.test(sql) ? [{ cnt: '3' }] : []) });
    await t.svc.deleteFinancialYear(5, true);
    const dels = t.calls.filter((c) => /DELETE FROM/.test(c[0]));
    expect(dels.map((c) => c[0].match(/DELETE FROM (\w+)/)[1])).toEqual(['yearend_head', 'yearend_member', 'bankopbal', 'yearend']);
    for (const c of dels) { expect(c[0]).toMatch(/WHERE (yearcode|fycode) = \$1/); expect(c[1]).toEqual([5]); }
    expect(t.calls.findIndex((c) => /pg_advisory_xact_lock/.test(c[0]))).toBeLessThan(t.calls.indexOf(dels[0])); expect(t.calls.some((c) => /pg_advisory_xact_lock/.test(c[0]))).toBe(true);
    expect(t.qr.commitTransaction).toHaveBeenCalledTimes(1); expect(t.qr.rollbackTransaction).not.toHaveBeenCalled(); expect(t.qr.release).toHaveBeenCalledTimes(1);
  });
  it('delete of a clean year just deletes it', async () => {
    const t = mk({ q: (sql) => (/COUNT/.test(sql) ? [{ cnt: '0' }] : []) });
    expect(await t.svc.deleteFinancialYear(5)).toEqual({ message: 'Financial Year 5 deleted.' });
    expect(t.calls.filter((c) => /DELETE/.test(c[0])).map((c) => [c[0].trim(), c[1]])).toEqual([['DELETE FROM yearend WHERE yearcode = $1', [5]]]);
  });
});

describe('financial-year/initiateTransfer (closing balances)', () => {
  // ES-876: the closing balance now comes from the shared head-balances query (the one the Balance Sheet uses), as at the last day
  const heads = [
    { head_code: 'A1', parent_code: null, closingbalance: '120' },
    { head_code: 'L1', parent_code: null, closingbalance: '80' },
    { head_code: 'I1', parent_code: null, closingbalance: '70' },
    { head_code: 'E1', parent_code: null, closingbalance: '40' },
  ];
  const q = (sql: string) => (/closingbalance FROM \(/.test(sql) ? heads : /AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : /MAX\(trfid\)/.test(sql) ? [{ max: '0' }] : []);
  it('archives the closing balance the Balance Sheet shows as at the last day of the year', async () => {
    const t = mk({ q }); await t.svc.initiateTransfer(5, 'u');
    const ins = t.calls.filter((c) => /INSERT INTO yearend_head/.test(c[0])).map((c) => [c[1][1], c[1][3]]);
    expect(ins).toEqual([['A1', 120], ['L1', 80], ['I1', 70], ['E1', 40]]);
    const read = t.calls.find((c) => /closingbalance FROM \(/.test(c[0]))!;
    expect(read[1]).toEqual(['2027-03-31']);
  });
  it('archives loans, CD, MD, SHR and SB balances and commits once', async () => {
    const t = mk({ q: (sql) => (/closingbalance FROM \(/.test(sql) ? heads : /AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : /FROM loan_master/.test(sql) ? [{ acc_type: 'RLN', mbno: '1', balance: '500' }] : /FROM ledger l\s+WHERE l.code IN/.test(sql) ? [{ mbno: '1', cd_bal: '10', md_bal: '0', md1_bal: '0', shr_bal: '5' }] : /FROM sbmaster/.test(sql) ? [{ mbno: '1', sb_bal: '7' }] : /MAX\(trfid\)/.test(sql) ? [{ max: '0' }] : []) });
    const r = await t.svc.initiateTransfer(5, 'u');
    const types = t.calls.filter((c) => /INSERT INTO yearend_member/.test(c[0])).map((c) => c[0].match(/'(CD|MD|SHR|SB)'/)?.[1] ?? c[1][1]);
    expect(types).toEqual(['RLN', 'CD', 'SHR', 'SB']); expect(r.message).toContain('4 member balances'); expect(t.qr.commitTransaction).toHaveBeenCalledTimes(1);
  });
  it('re-running the transfer first clears the previous archive of that year', async () => {
    const t = mk({ q }); await t.svc.initiateTransfer(5, 'u');
    expect(t.calls.some((c) => /DELETE FROM yearend_head WHERE yearcode/.test(c[0]))).toBe(true);
  });
  it('a failure rolls the whole transfer back and is reported as 400', async () => {
    const t = mk({ q: (sql) => { if (/INSERT INTO yearend_head/.test(sql)) throw new Error('boom'); return /closingbalance FROM \(/.test(sql) ? heads : /AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : []; } });
    await expect(t.svc.initiateTransfer(5, 'u')).rejects.toThrow(/Year-end transfer failed: boom/);
    expect(t.qr.rollbackTransaction).toHaveBeenCalled(); expect(t.qr.release).toHaveBeenCalled();
  });
  it('404 for an unknown year (nothing started)', async () => {
    const t = mk({ found: null }); await expect(t.svc.initiateTransfer(9, 'u')).rejects.toThrow(NotFoundException);
    expect(t.qr.connect).not.toHaveBeenCalled();
  });
  it('a closed year cannot be transferred again', async () => {
    await expect(mk({ found: fy({ closedAt: new Date() }) }).svc.initiateTransfer(5, 'u')).rejects.toThrow(BadRequestException);
  });
});

describe('financial-year/performBalanceTransfer', () => {
  const heads = (sql: string, p?: any[]) => (/SELECT code, head_name/.test(sql) ? [{ code: p![0], head_name: 'H' }] : /is_root/.test(sql) ? [{ is_root: false, has_children: false }] : /MAX\(trans_no/.test(sql) ? [{ next: '10' }] : /MAX\(ledgerid/.test(sql) ? [{ next: '20' }] : /MAX\(id\)/.test(sql) ? [{ n: '3' }] : []);
  const t0 = (o: any = {}) => ({ fromAccount: 'A1', toAccount: 'A2', amount: 100, ...o });
  it.each([[0], [-5], ['abc'], [NaN], [Infinity], [undefined]])('rejects amount %p', async (amount) => {
    await expect(mk({ q: heads }).svc.performBalanceTransfer(t0({ amount }), 'u')).rejects.toThrow(/amount must be a number greater than zero/);
  });
  it('rejects missing accounts and identical accounts', async () => {
    await expect(mk({ q: heads }).svc.performBalanceTransfer(t0({ fromAccount: '' }), 'u')).rejects.toThrow(/required/);
    await expect(mk({ q: heads }).svc.performBalanceTransfer(t0({ toAccount: ' A1 ' }), 'u')).rejects.toThrow(/must be different/);
  });
  it('rejects an invalid date', async () => {
    await expect(mk({ q: heads }).svc.performBalanceTransfer(t0({ transferDate: 'zzz' }), 'u')).rejects.toThrow(/not a valid date/);
  });
  it('rejects an unknown account and rolls back', async () => {
    const t = mk({ q: (sql, p) => (/SELECT code, head_name/.test(sql) && p![0] === 'A2' ? [] : heads(sql, p)) });
    await expect(t.svc.performBalanceTransfer(t0(), 'u')).rejects.toThrow(/Account A2 not found/); expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('rejects a group head (root or with children)', async () => {
    const t = mk({ q: (sql, p) => (/is_root/.test(sql) ? [{ is_root: false, has_children: true }] : heads(sql, p)) });
    await expect(t.svc.performBalanceTransfer(t0(), 'u')).rejects.toThrow(/group head/);
  });
  it('posts a balanced DR / CR pair with consecutive numbers and rounds the amount to paise', async () => {
    const t = mk({ q: heads }); const r = await t.svc.performBalanceTransfer(t0({ amount: 100.456 }), 'u');
    const ins = t.calls.filter((c) => /INSERT INTO ledger/.test(c[0]));
    expect(r.success).toBe(true); expect(ins).toHaveLength(2);
    expect(ins[0][0]).toContain("'DR'"); expect(ins[1][0]).toContain("'CR'");
    expect(ins[0][1][4]).toBe(100.46); expect(ins[1][1][4]).toBe(100.46);
    expect(ins[0][1][3]).toBe('A1'); expect(ins[1][1][3]).toBe('A2'); expect(ins[1][1][1]).toBe(ins[0][1][1]); // ES-998: both legs share one trans_no
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('takes an advisory lock before reading the maximum numbers', async () => {
    const t = mk({ q: heads }); await t.svc.performBalanceTransfer(t0(), 'u');
    const lock = t.calls.findIndex((c) => /pg_advisory_xact_lock/.test(c[0])); const max = t.calls.findIndex((c) => /MAX\(trans_no/.test(c[0]));
    expect(lock).toBeGreaterThan(-1); expect(lock).toBeLessThan(max);
  });
  it('an amount of one crore or more asks for confirmation instead of posting silently', async () => {
    await expect(mk({ q: heads }).svc.performBalanceTransfer(t0({ amount: 1e12 }), 'u')).rejects.toThrow(BadRequestException);
  });
});

describe('financial-year/closing preview and P&L year end', () => {
  it('preview: totals and net profit, reserve head', async () => {
    const t = mk({ q: (sql) => (/GROUP|COALESCE\(SUM/.test(sql) ? [{ total_income: '1000.10', total_expense: '400.05' }] : /pflag IN/.test(sql) ? [{ code: 'I1', head_name: 'Interest', pflag: 'I', closing_bal: '1000.10' }] : /code = \$1/.test(sql) ? [{ code: 'L1006', head_name: 'RESERVE FUND' }] : []) });
    expect(await t.svc.getClosingEntriesPreview(5)).toMatchObject({ totalIncome: 1000.1, totalExpense: 400.05, netProfit: 600.05, reserveHead: { code: 'L1006', name: 'RESERVE FUND' } });
  });
  it('preview: reserve head null when missing', async () => {
    expect((await mk({ q: () => [] }).svc.getClosingEntriesPreview(5)).reserveHead).toBeNull();
  });
  it('P&L year end: no active year', async () => { await expect(mk({ current: null }).svc.performPLYearEndProcess('u')).rejects.toThrow(/No active financial year/); });
  it('P&L year end: refuses a closed year', async () => {
    await expect(mk({ current: fy({ closedAt: new Date() }) }).svc.performPLYearEndProcess('u')).rejects.toThrow(/already closed/);
  });
  it('P&L year end: needs the closing transfer first', async () => {
    const t = mk({ current: fy(), q: (sql) => (/COUNT/.test(sql) ? [{ cnt: '0' }] : []) });
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/Transfer Entries for Closing/);
  });
  it('P&L year end: refuses to run without the Reserve Fund head and rolls back', async () => {
    const t = mk({ current: fy(), q: (sql) => (/AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : /AS s, /.test(sql) ? [{ s: '2027-04-01', e: '2028-03-31' }] : /COUNT/.test(sql) ? [{ cnt: '5' }] : /COALESCE\(SUM/.test(sql) ? [{ total_income: '100', total_expense: '40' }] : []) });
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/Reserve Fund head/); expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('P&L year end: profit goes to the reserve head, income/expense heads reset, new year created with the next code', async () => {
    const t = mk({
      current: fy(),
      q: (sql) => (/AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : /AS s, /.test(sql) ? [{ s: '2027-04-01', e: '2028-03-31' }] : /COUNT/.test(sql) ? [{ cnt: '5' }] : /COALESCE\(SUM/.test(sql) ? [{ total_income: '100', total_expense: '40' }] : /SELECT code FROM headmaster/.test(sql) ? [{ code: 'L1006' }] : /SELECT yearcode FROM yearend/.test(sql) ? [] : []),
    });
    await t.svc.performPLYearEndProcess('u');
    const profit = t.calls.find((c) => /op_bal, 0\) \+ \$1/.test(c[0]));
    expect(profit![1]).toEqual([60, 'L1006']);
    expect(t.calls.some((c) => /SET op_bal = 0 WHERE pflag IN \('I', 'E'\)/.test(c[0]))).toBe(true);
    const ins = t.calls.find((c) => /INSERT INTO yearend \(/.test(c[0]));
    expect(ins![1].slice(0, 3)).toEqual([6, '2027-04-01', '2028-03-31']); // ES-876: plain dates worked out in SQL, no JS Date / time zone
  });
  it('P&L year end marks the year as closed so it cannot be run twice', async () => {
    const t = mk({
      current: fy(),
      q: (sql) => (/AS d FROM yearend/.test(sql) ? [{ d: '2027-03-31' }] : /AS s, /.test(sql) ? [{ s: '2027-04-01', e: '2028-03-31' }] : /COUNT/.test(sql) ? [{ cnt: '5' }] : /COALESCE\(SUM/.test(sql) ? [{ total_income: '100', total_expense: '40' }] : /SELECT code FROM headmaster/.test(sql) ? [{ code: 'L1006' }] : []),
    });
    await t.svc.performPLYearEndProcess('u');
    const closed = t.calls.some((c) => /closed_at|closedAt/i.test(c[0])) || t.repo.update.mock.calls.length > 0;
    expect(closed).toBe(true);
  });
});

describe('financial-year/createFinancialYear start date (ES-1299)', () => {
  // the two ways a year end is stored: local midnight and UTC midnight
  for (const [name, end] of [['local midnight', new Date(2028, 2, 31)], ['UTC midnight', new Date('2028-03-31')]] as const) {
    const after = () => mk({ last: [fy({ yearCode: 2, endDate: end })] }).svc;
    it(`year ending at ${name}: 1 April is accepted`, async () => {
      await expect(after().createFinancialYear('2028-04-01', '2029-03-31', 'u')).resolves.toBeDefined();
    });
    it(`year ending at ${name}: 31 March and 2 April are refused`, async () => {
      await expect(after().createFinancialYear('2028-03-31', '2029-03-30', 'u')).rejects.toThrow(/must start on 2028-04-01/);
      await expect(after().createFinancialYear('2028-04-02', '2029-03-31', 'u')).rejects.toThrow(/must start on 2028-04-01/);
    });
  }
});
