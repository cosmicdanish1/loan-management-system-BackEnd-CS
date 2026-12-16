import { BadRequestException } from '@nestjs/common';
import { FinancialYearService } from '../../../src/modules/admin/services/financial-year.service';
import { buildHeadBalancesSelect, HEAD_BALANCES_SELECT, HEAD_BALANCES_SELECT_AS_ON } from '../../../src/modules/utilities/head-balances.sql';
import { CARRY_DATE_SQL, FY_DATE, PRIOR_PROFIT_SQL, cashLedgerOpeningSql, cashBookOpeningSql } from '../../../src/modules/utilities/carry-forward.sql';
import { HEAD_BALANCES_SQL } from '../../../src/modules/admin/services/day-end-snapshot';
import { cashOpeningSql } from '../../../src/modules/report/services-v2/ledger-types';

// The arithmetic itself is proven on a scratch Postgres database by tests/qa/es876-carry-forward-scratch-db.js (233 checks);
// these tests pin the shape of the SQL and the guards of the year-end service.
function mk(q: (sql: string, params?: any[]) => any, fy: any = { yearCode: 2, startDate: new Date('2027-04-01'), endDate: new Date('2028-03-31'), closedAt: null }) {
  const qb: any = { where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(fy) };
  const repo: any = { findOne: jest.fn().mockResolvedValue(fy), createQueryBuilder: jest.fn(() => qb), update: jest.fn() };
  const calls: any[] = [];
  const run = jest.fn(async (sql: string, params?: any[]) => { calls.push([sql, params]); return q(sql, params) ?? []; });
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: run };
  const ds: any = { query: run, createQueryRunner: jest.fn(() => qr) };
  return { svc: new FinancialYearService(repo, ds), qr, calls };
}

describe('ES-876 carry-forward SQL', () => {
  it('year dates are read with the +6 hours rule (00:00, 05:30 and 18:30 of the day before all give the intended day)', () => {
    expect(FY_DATE('end_date')).toBe("((end_date + interval '6 hours')::date)");
    expect(CARRY_DATE_SQL).toContain('closed_at IS NOT NULL');
    expect(CARRY_DATE_SQL).toContain('MAX(');
  });
  it('without an as-on date only the ledger after the carry date is counted', () => {
    expect(HEAD_BALANCES_SELECT).toContain(`(${CARRY_DATE_SQL} IS NULL OR trans_date::date > ${CARRY_DATE_SQL})`);
    expect(HEAD_BALANCES_SELECT).not.toContain('$1');
  });
  it('with an as-on date a date on or before the carry date is rebuilt backwards', () => {
    const sql = HEAD_BALANCES_SELECT_AS_ON(3);
    expect(sql).toContain('$3::date');
    expect(sql).toContain(`$3::date <= ${CARRY_DATE_SQL}`);
    expect(sql).toContain(PRIOR_PROFIT_SQL);               // the reserve head takes the closed years' profit back out
    expect(sql).toContain("hm.code = 'L1006'");
  });
  it('the year-end archive query lists every head and takes the side from pflag', () => {
    const sql = buildHeadBalancesSelect({ allHeads: true, creditExpr: `UPPER(TRIM(COALESCE(hm.pflag, ''))) NOT IN ('A', 'E')`, asOnParam: 1 });
    expect(sql).not.toContain("WHERE hm.code <> 'M1000'");
    expect(sql).toContain("NOT IN ('A', 'E')");
  });
  it('the screens still exclude the root and group heads', () => {
    expect(HEAD_BALANCES_SELECT).toContain("WHERE hm.code <> 'M1000'");
    expect(HEAD_BALANCES_SELECT).toContain("COALESCE(hm.pflag, '') <> 'R'");
  });
  it('Day-End snapshot, cash opening and cash book opening all use the same carry date', () => {
    for (const sql of [HEAD_BALANCES_SQL, cashOpeningSql(), cashLedgerOpeningSql('$1'), cashBookOpeningSql('$1')]) expect(sql).toContain(CARRY_DATE_SQL);
    expect(cashOpeningSql('$2')).toContain('$2::date');
  });
  it('the snapshot treats a head with an empty pflag and an L / I code as credit-normal, like the year-end archive', () => {
    expect(HEAD_BALANCES_SQL).toContain("h.code LIKE 'L%' OR h.code LIKE 'I%'");
  });
});

describe('ES-876 year end service guards', () => {
  const head = (code: string, closingbalance: any) => ({ head_code: code, parent_code: null, closingbalance });
  const base = (extra: (sql: string, params?: any[]) => any) => (sql: string, params?: any[]) =>
    extra(sql, params) ?? (/AS d FROM yearend/.test(sql) ? [{ d: '2028-03-31' }] : /AS s, /.test(sql) ? [{ s: '2028-04-01', e: '2029-03-31' }] : undefined);

  it('Transfer Entries refuses while an earlier year is still open', async () => {
    const t = mk(base((sql) => (/yearcode < \$1/.test(sql) ? [{ yearcode: 1 }] : undefined)));
    await expect(t.svc.initiateTransfer(2, 'u')).rejects.toThrow(/Financial Year 1 is not closed yet/);
    expect(t.calls.some((c) => /INSERT INTO yearend_head/.test(c[0]))).toBe(false);
  });
  it('P&L Year End stops when the archive no longer matches the books (changed amount)', async () => {
    const t = mk(base((sql) => (/closingbalance FROM \(/.test(sql) ? [head('A1', '500'), head('L1', '500')]
      : /SELECT head_code, closing_bal FROM yearend_head/.test(sql) ? [{ head_code: 'A1', closing_bal: '500' }, { head_code: 'L1', closing_bal: '450' }]
      : /COUNT/.test(sql) ? [{ cnt: '2' }] : undefined)));
    const p = t.svc.performPLYearEndProcess('u');
    await expect(p).rejects.toThrow(/no longer match the books as at 2028-03-31 \(1 head\(s\), for example L1\)/);
    expect(t.calls.some((c) => /SET op_bal/.test(c[0]))).toBe(false);
    expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('P&L Year End stops when a head has a balance but no archive row', async () => {
    const t = mk(base((sql) => (/closingbalance FROM \(/.test(sql) ? [head('A1', '500'), head('A2', '10')]
      : /SELECT head_code, closing_bal FROM yearend_head/.test(sql) ? [{ head_code: 'A1', closing_bal: '500' }]
      : /COUNT/.test(sql) ? [{ cnt: '1' }] : undefined)));
    await expect(t.svc.performPLYearEndProcess('u')).rejects.toThrow(/for example A2/);
  });
  it('P&L Year End goes on when the archive equals the books, carries every head except income / expense, and creates plain-date next year', async () => {
    const t = mk(base((sql) => (/closingbalance FROM \(/.test(sql) ? [head('A1', '500.004'), head('L1', 0)]
      : /SELECT head_code, closing_bal FROM yearend_head/.test(sql) ? [{ head_code: 'A1', closing_bal: '500' }]
      : /COUNT/.test(sql) ? [{ cnt: '1' }] : /COALESCE\(SUM/.test(sql) ? [{ total_income: '100', total_expense: '40' }] : /SELECT code FROM headmaster WHERE code/.test(sql) ? [{ code: 'L1006' }] : undefined)));
    await t.svc.performPLYearEndProcess('u');
    const carry = t.calls.find((c) => /SET op_bal = ROUND\(yh\.closing_bal/.test(c[0]))!;
    expect(carry[0]).toContain("NOT IN ('I', 'E')");              // a head with an empty pflag is carried too
    expect(carry[0]).not.toContain("IN ('A', 'L', 'R')");
    const ins = t.calls.find((c) => /INSERT INTO yearend \(/.test(c[0]))!;
    expect(ins[1].slice(0, 3)).toEqual([3, '2028-04-01', '2029-03-31']);
    expect(t.qr.commitTransaction).toHaveBeenCalled();
  });
  it('closing a year on its own is refused: only P&L Year End carries the balances forward', async () => {
    const t = mk(() => []);
    await expect(t.svc.closeFinancialYear(2, 'u')).rejects.toThrow(BadRequestException);
    expect(t.calls.some((c) => /closed_at = NOW/.test(c[0]))).toBe(false);
  });
});
