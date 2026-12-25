import { NotFoundException } from '@nestjs/common';
import { MemberSalaryService } from '../../../src/modules/mobile/data/member-salary.service';
import { monthIndex, toSalaryMonths } from '../../../src/modules/mobile/data/member-salary.mapper';

const ME = { mbno: '900000001', deviceId: 7 };
const CURRENT = monthIndex(2026, 8);
const row = (year: number, month: number, over: object = {}): any => ({
  year, month, total: '600', balance: '0', posted: true, posted_on: `${year}-${String(month).padStart(2, '0')}-12`, written_off: '0', at_counter: false,
  rln: 0, rln_interest: 0, aln: 0, aln_interest: 0, eln: 0, eln_interest: 0, mln: 0, mln_interest: 0, deposit: '600', frs1: 0, frs2: 0, shares: 0, ...over,
});
const unposted = { posted: false, posted_on: null, balance: '600' };
const loan = (loantype: string, caseno: string, over: object = {}) => ({ loantype, caseno, given_on: '2020-01-01', running: true, ...over });
const run = (rows: any[], loans: any[] = [], repayments: any[] = []) => toSalaryMonths({ current: CURRENT, rows, loans, repayments });
const part = (kind: string, amount: string, loanType: string | null = null, caseNo: string | null = null) => ({ kind, loanType, caseNo, amount });

describe('toSalaryMonths', () => {
  it('all of it came', () => {
    expect(run([row(2026, 7)])).toEqual([
      { month: '2026-07-01', asked: '600.00', received: '600.00', receivedOn: '2026-07-12', status: 'RECEIVED', parts: [part('DEPOSIT', '600.00')], missing: null },
    ]);
  });

  it('on its way: received is null, not zero', () => {
    expect(run([row(2026, 9, unposted)])[0]).toMatchObject({ received: null, receivedOn: null, status: 'WAITING', missing: null });
  });

  it('never posted: after a later posted month, or when its time is long over', () => {
    expect(run([row(2026, 7, unposted), row(2026, 8)])[0]).toMatchObject({ received: null, status: 'NOT_RECORDED' });
    expect(run([row(2026, 6, unposted)])[0].status).toBe('WAITING');
    expect(run([row(2026, 5, unposted)])[0].status).toBe('NOT_RECORDED');
  });

  it('short: what is missing, and no invented day', () => {
    expect(run([row(2026, 7, { balance: '225.50' })])[0]).toMatchObject({ received: '374.50', status: 'SHORT', missing: { amount: '225.50', cameOn: null } });
    expect(run([row(2026, 7, { balance: '600' })])[0]).toMatchObject({ received: '0.00', receivedOn: null, missing: { amount: '600.00' } });
  });

  it('an amount the office gave up did not come in', () => {
    expect(run([row(2026, 7, { written_off: '100' })])[0]).toMatchObject({ received: '500.00', status: 'SHORT', missing: { amount: '100.00', cameOn: null } });
  });

  it('paid at the counter instead: nothing from the salary, and the day it came', () => {
    expect(run([row(2026, 7, { at_counter: true })])[0]).toMatchObject({ received: '0.00', receivedOn: null, status: 'SHORT', missing: { amount: '600.00', cameOn: '2026-07-12' } });
    expect(run([row(2026, 7, { at_counter: true, balance: '10' })])[0].missing).toEqual({ amount: '600.00', cameOn: null });
  });

  it('several loans: the cases and amounts booked on the loan accounts', () => {
    const r = row(2026, 7, { total: '5600', rln: '3000', aln: '1500', rln_interest: '500' });
    const paid = [
      { year: 2026, month: 7, loantype: 'RLN', caseno: '11', amount: '3400' }, { year: 2026, month: 7, loantype: 'ALN', caseno: '22', amount: '1600' },
      { year: 2026, month: 6, loantype: 'ALN', caseno: '22', amount: '999' },
    ];
    expect(run([r], [], paid)[0].parts).toEqual([part('LOAN', '3400.00', 'RLN', '11'), part('LOAN', '1600.00', 'ALN', '22'), part('DEPOSIT', '600.00')]);
  });

  it('several loans, not booked yet: interest that cannot be placed stands alone', () => {
    const r = row(2026, 9, { ...unposted, total: '5600', rln: '3000', aln: '1500', rln_interest: '500' });
    expect(run([r], [loan('RLN', '11'), loan('ALN', '22')])[0].parts).toEqual([
      part('LOAN', '3000.00', 'RLN', '11'), part('LOAN', '1500.00', 'ALN', '22'), part('LOAN_INTEREST', '500.00'), part('DEPOSIT', '600.00'),
    ]);
  });

  it('one loan gets all the interest, whichever column the desktop used', () => {
    const r = row(2026, 9, { ...unposted, total: '2600', aln: '1500', rln_interest: '500' });
    expect(run([r], [loan('ALN', '22')])[0].parts[0]).toEqual(part('LOAN', '2000.00', 'ALN', '22'));
  });

  it('a case number only when no other loan can be meant', () => {
    const r = row(2026, 9, { ...unposted, total: '2100', aln: '1500' });
    const caseOf = (loans: any[]) => [run([r], loans)[0].parts[0].loanType, run([r], loans)[0].parts[0].caseNo];
    expect(caseOf([loan('ALN', '22'), loan('ALN', '23')])).toEqual(['ALN', null]);
    expect(caseOf([loan('ALN', '22'), loan('ALN', '23', { running: false })])).toEqual(['ALN', '22']);
    expect(caseOf([loan('ALN', '22'), loan('ALN', '23', { given_on: '2026-10-01' })])).toEqual(['ALN', '22']);
    expect(caseOf([loan('ELN', '31')])).toEqual(['ELN', '31']);
    expect(caseOf([])).toEqual(['ALN', null]);
  });

  it('the parts always add up to what was asked', () => {
    expect(run([row(2026, 7, { total: '725', frs1: '50', frs2: '25', shares: '30' })])[0].parts).toEqual([
      part('DEPOSIT', '600.00'), part('FRS1', '50.00'), part('FRS2', '25.00'), part('SHARES', '30.00'), part('OTHER', '20.00'),
    ]);
    expect(run([row(2026, 7, { total: '500' })])[0].parts).toEqual([part('OTHER', '500.00')]);
  });

  it('the newest twelve months, oldest first; a month with nothing asked is left out', () => {
    const rows = Array.from({ length: 13 }, (_, i) => { const m = CURRENT + 1 - i; return row(Math.floor(m / 12), (m % 12) + 1); });
    const months = run([...rows, row(2026, 8, { total: 0, deposit: 0 })]).map((x) => x.month);
    expect(months).toHaveLength(12);
    expect([months[0], months[11]]).toEqual(['2025-10-01', '2026-09-01']);
  });
});

describe('MemberSalaryService', () => {
  beforeAll(() => { jest.useFakeTimers({ now: new Date(2026, 11, 25, 12) }); });
  afterAll(() => { jest.useRealTimers(); });

  function build(on = true, rows: any[] = [], workDay = '2026-08-26') {
    const ds = { query: jest.fn(async (sql: string, _p?: any[]) => (sql.includes('getworkingdate') ? [{ d: workDay }] : sql.includes('demand_master') ? rows : [])) };
    const flags = { assertOn: jest.fn(async (_k: string) => { if (!on) throw new NotFoundException('off'); }) };
    return { ds, flags, svc: new MemberSalaryService(ds as any, flags as any) };
  }

  it('every query is for the member in the token, and nothing private is asked for or returned', async () => {
    const { svc, ds, flags } = build(true, [{ ...row(2026, 7), officeno: 'SECRET', receipt_vchr_no: 'SECRET' }]);
    const r = await svc.deductions(ME);
    expect(flags.assertOn).toHaveBeenCalledWith('salary');
    const own = ds.query.mock.calls.filter((c) => !c[0].includes('getworkingdate'));
    expect(own).toHaveLength(3);
    for (const [sql, p] of own) {
      expect(sql).toMatch(/mbno = \$1/);
      expect(p![0]).toBe('900000001');
      expect(sql).not.toMatch(/pay_|gross|salary|member_master|signature|aadh/i);
    }
    expect(r.asOf).toBe('2026-08-26');
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  it('thirteen months are named: next month back to twelve before it, over the turn of the year', async () => {
    const { svc, ds } = build();
    await svc.deductions(ME);
    const [, y, m] = ds.query.mock.calls.find((c) => c[0].includes('demand_master'))![1]!;
    expect([y[0], m[0], y[12], m[12], y.length]).toEqual([2027, 1, 2026, 1, 13]);
    expect([y[1], m[1]]).toEqual([2026, 12]);
  });

  it('no deduction: an empty list', async () => {
    await expect(build().svc.deductions(ME)).resolves.toEqual({ asOf: '2026-08-26', months: [] });
  });

  it('switched off: nothing is read', async () => {
    const { svc, ds } = build(false);
    await expect(svc.deductions(ME)).rejects.toBeInstanceOf(NotFoundException);
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('a database error is an error, never "nothing is taken"', async () => {
    const t = build();
    t.ds.query.mockRejectedValue(new Error('db down'));
    await expect(t.svc.deductions(ME)).rejects.toThrow('db down');
  });
});
