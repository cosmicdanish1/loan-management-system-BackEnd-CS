import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { MemberDepositService } from '../../../src/modules/mobile/data/member-deposit.service';

const ME = { mbno: '900000001', deviceId: 7 };
const YEAR = 4;

/** The 12 months of April 2026 - March 2027 as the RD/CD Repayment window gives them. */
const dues = (expected: number, rows: Record<string, object> = {}) =>
  Array.from({ length: 12 }, (_, i) => {
    const m = ((i + 3) % 12) + 1;
    const key = `${i < 9 ? 2026 : 2027}-${String(m).padStart(2, '0')}`;
    return { dueDate: `${key}-05`, expectedAmount: expected, paidAmount: 0, paidDate: null, status: 'UNPAID', ...(rows[key] ?? {}) };
  });
const paidRow = (expected: number, paid: number) => ({ expectedAmount: expected, paidAmount: paid, status: paid >= expected ? 'PAID' : 'PARTIAL' });

function build(over: { on?: boolean; workDay?: string | null; noYear?: boolean; balance?: number; monthly?: number; months?: any[]; dues?: any[]; explain?: any } = {}) {
  const workDay = over.workDay === undefined ? '2026-08-26' : over.workDay;
  const ds = {
    query: jest.fn(async (sql: string, _p?: any[]) => {
      if (sql.includes('getworkingdate')) return workDay ? [{ d: workDay }] : [];
      if (sql.includes('FROM yearend')) return over.noYear ? [] : [{ yearcode: YEAR }];
      return [];
    }),
  };
  const balances = { getQuickBalance: jest.fn(async (..._a: any[]) => ({ shares: 1000, compulsoryDeposit: over.balance ?? 0 })) };
  const rdInterest = {
    explain: jest.fn(async (..._a: any[]) => ({
      mbno: ME.mbno, memberName: 'SECRET NAME', fyStart: '2026-04-01', fyEnd: '2027-03-31', rate: 7,
      months: over.months ?? [],
      totals: { totalAllowed: 700.5, totalDenied: 600.25 },
      decision: { effective: 'ALLOW', needsDecision: false, by: 'SECRET STAFF', reason: 'SECRET REASON' },
      closed: null,
      ...(over.explain ?? {}),
    })),
  };
  const rdConfig = { getCurrentAmount: jest.fn(async (..._a: any[]) => over.monthly ?? 0) };
  const rdRepayment = { getPendingInstallments: jest.fn(async (..._a: any[]) => over.dues ?? dues(over.monthly ?? 0)) };
  const flags = { assertOn: jest.fn(async (_k: string) => { if (over.on === false) throw new NotFoundException('off'); }) };
  const svc = new MemberDepositService(ds as any, balances as any, rdInterest as any, rdConfig as any, rdRepayment as any, flags as any);
  return { svc, ds, balances, rdInterest, rdConfig, rdRepayment, flags };
}

const month = (key: string, status: string, amount = 500, paidDate: string | null = `${key}-05`) => ({ dueDate: `${key}-05`, paidDate, amount, status });
const statuses = (d: any) => Object.fromEntries(d.months.map((m: any) => [m.dueDate.slice(0, 7), m.status]));

describe('MemberDepositService', () => {
  it('asks every desktop service only for the member in the token, in the year of the working date', async () => {
    const { svc, ds, balances, rdInterest, rdConfig, rdRepayment, flags } = build({ balance: 500 });
    await svc.recurring(ME);
    expect(flags.assertOn).toHaveBeenCalledWith('rd');
    expect(balances.getQuickBalance).toHaveBeenCalledWith('900000001');
    expect(rdInterest.explain).toHaveBeenCalledWith('900000001', YEAR);
    expect(rdRepayment.getPendingInstallments).toHaveBeenCalledWith('900000001', YEAR);
    expect(rdConfig.getCurrentAmount).toHaveBeenCalledWith('900000001', YEAR, new Date(2026, 7, 26));
    expect(ds.query.mock.calls.find((c) => c[0].includes('FROM yearend'))![1]).toEqual(['2026-08-26']);
  });

  it('switched off: "not found", and nothing is read', async () => {
    const { svc, ds, rdInterest } = build({ on: false, balance: 500 });
    await expect(svc.recurring(ME)).rejects.toBeInstanceOf(NotFoundException);
    expect(ds.query).not.toHaveBeenCalled();
    expect(rdInterest.explain).not.toHaveBeenCalled();
  });

  it('no deposit at all: null', async () => {
    await expect(build().svc.recurring(ME)).resolves.toEqual({ asOf: '2026-08-26', deposit: null });
  });

  it('a balance alone, or a monthly amount alone, is a deposit', async () => {
    expect((await build({ balance: 100 }).svc.recurring(ME)).deposit).toMatchObject({ balance: '100.00', monthlyAmount: null, months: [] });
    expect((await build({ monthly: 500 }).svc.recurring(ME)).deposit).toMatchObject({ balance: '0.00', monthlyAmount: '500.00' });
  });

  it('no financial year for the working date is an error, never "no deposit"', async () => {
    await expect(build({ noYear: true }).svc.recurring(ME)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a desktop service that fails is an error, never "no deposit"', async () => {
    const t = build();
    t.rdInterest.explain.mockRejectedValueOnce(new Error('db down'));
    await expect(t.svc.recurring(ME)).rejects.toThrow('db down');
  });

  it('overdue follows the working date; the due day itself is not overdue', async () => {
    const at = async (workDay: string) => statuses((await build({ monthly: 500, workDay }).svc.recurring(ME)).deposit);
    expect((await at('2026-08-05'))['2026-08']).toBe('UPCOMING');
    expect((await at('2026-08-06'))['2026-08']).toBe('OVERDUE');
    expect((await at('2026-08-06'))['2026-07']).toBe('OVERDUE');
    expect((await at('2026-08-06'))['2026-09']).toBe('UPCOMING');
  });

  it('paid, part paid, not posted yet: amounts, dates and the total of the months', async () => {
    const { svc } = build({
      balance: 1234.5, monthly: 500,
      months: [month('2026-04', 'ON_TIME'), month('2026-05', 'LATE', 500, '2026-08-26'), month('2026-06', 'ON_TIME', 200.5), month('2026-07', 'NOT_POSTED', 500, null)],
      dues: dues(500, { '2026-04': paidRow(500, 500), '2026-05': { ...paidRow(500, 500), dueDate: new Date(2026, 4, 5) }, '2026-06': paidRow(500, 200.5), '2026-07': paidRow(500, 500) }),
    });
    const d = (await svc.recurring(ME)).deposit!;
    expect(d.months.slice(0, 6)).toEqual([
      { dueDate: '2026-04-05', amount: '500.00', paid: '500.00', paidOn: '2026-04-05', status: 'PAID' },
      { dueDate: '2026-05-05', amount: '500.00', paid: '500.00', paidOn: '2026-08-26', status: 'PAID' },
      { dueDate: '2026-06-05', amount: '500.00', paid: '200.50', paidOn: '2026-06-05', status: 'PARTIAL' },
      { dueDate: '2026-07-05', amount: '500.00', paid: '0.00', paidOn: null, status: 'PROCESSING' },
      { dueDate: '2026-08-05', amount: '500.00', paid: '0.00', paidOn: null, status: 'OVERDUE' },
      { dueDate: '2026-09-05', amount: '500.00', paid: '0.00', paidOn: null, status: 'UPCOMING' },
    ]);
    expect(d.months).toHaveLength(12);
    expect(d.paidThisYear).toBe('1200.50');
    expect(d.balance).toBe('1234.50'); // the stored balance, never added up here
    expect(d.year).toEqual({ from: '2026-04-01', to: '2027-03-31' });
  });

  it('a payroll deposit that is only in the ledger is PAID, not overdue; several in a month are added up', async () => {
    const { svc } = build({ balance: 9000, months: [month('2026-04', 'ON_TIME', 300, '2026-04-10'), month('2026-04', 'ON_TIME', 200, '2026-04-30'), { ...month('2026-05', 'MISSED', 0, null), dueDate: '2026-05-01' }] });
    const d = (await svc.recurring(ME)).deposit!;
    expect(d.months).toEqual([
      { dueDate: '2026-04-05', amount: '500.00', paid: '500.00', paidOn: '2026-04-30', status: 'PAID' },
      { dueDate: '2026-05-05', amount: null, paid: '0.00', paidOn: null, status: 'OVERDUE' }, // amount not set by the office: not guessed
    ]);
  });

  it('months before the member began are left out', async () => {
    const list = dues(500).map((x) => (x.dueDate < '2026-08' ? { ...x, expectedAmount: 0 } : x));
    const d = (await build({ monthly: 500, dues: list }).svc.recurring(ME)).deposit!;
    expect(d.months[0].dueDate).toBe('2026-08-05');
    expect(d.months).toHaveLength(8);
  });

  it('interest is the desktop figure that applies: allowed, denied, under review, or credited', async () => {
    const interest = async (explain: any) => (await build({ balance: 1, monthly: 500, explain }).svc.recurring(ME)).deposit!;
    expect((await interest({})).interest).toEqual({ ratePercent: '7', amount: '700.50', status: 'ESTIMATE' });
    expect((await interest({ decision: { effective: 'DENY', needsDecision: false } })).interest).toMatchObject({ amount: '600.25', status: 'ESTIMATE' });
    expect((await interest({ decision: { effective: 'DENY', needsDecision: true } })).interest).toMatchObject({ amount: '600.25', status: 'UNDER_REVIEW' });
    const closed = await interest({ closed: { totalInterestCredited: 650, closedBy: 'SECRET STAFF' } });
    expect(closed.interest).toMatchObject({ amount: '650.00', status: 'CREDITED' });
    expect((await interest({ closed: { totalInterestCredited: null } })).interest).toMatchObject({ amount: null, status: 'CREDITED' });
    expect(closed.months).toEqual([]); // nothing more can be paid for a closed year
  });

  it('sends only the named fields: no staff name, reason or member name', async () => {
    const r = await build({ balance: 500, monthly: 500, months: [month('2026-04', 'ON_TIME')] }).svc.recurring(ME);
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(Object.keys(r.deposit!).sort()).toEqual(['balance', 'interest', 'monthlyAmount', 'months', 'paidThisYear', 'year']);
  });
});
