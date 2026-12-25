jest.mock('../../../src/modules/shared/utils/posting-date', () => ({
  ...jest.requireActual('../../../src/modules/shared/utils/posting-date'),
  resolvePostingDate: jest.fn(async () => ({ date: '2026-08-29' })), assertPostingDateOpen: jest.fn(async () => undefined),
}));
import { LoanRepaymentService } from '../../../src/modules/loan/services-v2/loan-repayment.service';
import { LoanEarlyClosureHoldService } from '../../../src/modules/loan/services-v2/early-closure/loan-early-closure-hold.service';

/** ES-1280: the closure collects whole rupees, but the principal it posts is the exact balance, so nothing stays behind. */
describe('Early closure posts the exact principal (ES-1280)', () => {
  const run = async (o: { balance: number; principals: number[]; apInterest: number; rounding?: string; noRow?: boolean }) => {
    const calls: any[] = [];
    const query = jest.fn(async (sql: string, p?: any[]) => {
      calls.push([sql, p]);
      if (/FROM loan_master WHERE/.test(sql)) return [{ mbno: '5', loantype: 'RLN', loan_amt: 51000, balance: o.balance, instal_amt: 2400, no_of_instal: 24, rate: 12, payment_date: '2026-01-01' }];
      if (/UPDATE loan_repayment_ledger/.test(sql)) return o.noRow ? [[], 0] : [[{ id: 1 }], 1];
      return [];
    });
    const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query };
    const svc: any = new LoanRepaymentService({ query, createQueryRunner: () => qr } as any, {} as any, {} as any);
    const stub = (name: string, value: any) => jest.spyOn(svc, name).mockResolvedValue(value);
    stub('assertLedgerReconciled', undefined); stub('getCurrentScheduleVersion', null); stub('getEffectiveGraceDay', 0); stub('getClosureGraceEnabled', false);
    stub('getInstallmentStatus', o.principals.map((principalDue, i) => ({ installmentNo: i + 1, dueDate: new Date(2026, i, 1), isDue: false, isFullyPaid: false, principalDue, interestDue: 0, penalDue: 0, monthsOverdue: 0 })));
    stub('getLedgerHistoryTotals', { totalPrincipalPaid: 51000 - o.balance });
    for (const n of ['getPayrollLagPrincipalOffset', 'getPayrollLagRefunded', 'getPayrollLagInterestOffset', 'getPayrollLagInterestRefunded']) stub(n, 0);
    stub('getRoundingMode', o.rounding ?? 'NEAREST');
    const side = stub('closeLoanAccountSideEffects', undefined);
    jest.spyOn(svc, 'currentMonthInGrace').mockReturnValue(null);
    jest.spyOn(svc, 'computeApClosureInterest').mockReturnValue({ apInterest: o.apInterest, futureInstallmentCount: o.principals.length, closureInterest: o.apInterest });
    const r = await svc.executeEarlyClosure('77', new Date(2026, 0, 15), 0, 'u', 'VCH1', false, '5');
    const ins = calls.filter((c) => /INSERT INTO loan_repayment_ledger/.test(c[0]) && /principal only/.test(String(c[1][12]))).map((c) => c[1][7]);
    return { r, qr, side, principal: Math.round(ins.reduce((s, x) => s + x, 0) * 100) / 100, less: calls.find((c) => /UPDATE loan_repayment_ledger/.test(c[0])), extra: calls.find((c) => /Rounding Adjustment/.test(String(c[1]?.[8]))) };
  };
  afterEach(() => jest.restoreAllMocks());

  it('rounded down: 49,167.31 is posted and taken off the member, 49,167 + interest is collected, 0.31 comes off the interest', async () => {
    const t = await run({ balance: 49167.31, principals: [25000, 24167.31], apInterest: 733 });
    expect(t.principal).toBe(49167.31); expect(t.side.mock.calls[0][3]).toBe(49167.31); expect(t.r.finalClosureAmount).toBe(49900);
    expect(t.less[1][0]).toBe(-0.31); expect(t.less[1][1]).toContain('less 0.31 rounding'); expect(t.extra).toBeUndefined(); expect(t.qr.commitTransaction).toHaveBeenCalledTimes(1);
  });
  it('rounded up: the extra paise are their own positive row, as before', async () => {
    const t = await run({ balance: 48202.88, principals: [24000, 24202.88], apInterest: 710 });
    expect(t.principal).toBe(48202.88); expect(t.side.mock.calls[0][3]).toBe(48202.88); expect(t.r.finalClosureAmount).toBe(48913); expect(t.less).toBeUndefined(); expect(t.extra[1][6]).toBe(0.12);
  });
  it('paise lost by the schedule itself go on the last installment, a schedule that is too long is cut', async () => {
    const short = await run({ balance: 49167.31, principals: [25000, 24167.29], apInterest: 733 }); expect(short.principal).toBe(49167.31);
    const long = await run({ balance: 49167.31, principals: [25000, 25000], apInterest: 733 }); expect(long.principal).toBe(49167.31);
  });
  it('whole rupees: no rounding row at all', async () => {
    const t = await run({ balance: 49000, principals: [25000, 24000], apInterest: 700 }); expect(t.less).toBeUndefined(); expect(t.extra).toBeUndefined(); expect(t.r.finalClosureAmount).toBe(49700);
  });
  it('a rounding that can not be placed stops the closure and posts nothing', async () => {
    await expect(run({ balance: 49167.31, principals: [25000, 24167.31], apInterest: 733, noRow: true })).rejects.toThrow(/could not be placed/);
  });

  describe('a closure with no interest', () => {
    const create = async (postedInterest: number) => {
      const rows: any[] = [];
      const query = jest.fn(async (sql: string, p?: any[]) => {
        if (/INSERT INTO transactions/.test(sql)) rows.push({ type: p![1], amount: p![3], code: p![7] });
        if (/FROM loan_master WHERE/.test(sql)) return [{ mbno: '5', loantype: 'RLN', balance: 49167.31 }];
        if (/INSERT INTO loan_early_closure_holds/.test(sql)) return [{ id: 1 }];
        if (/FROM getworkingdate/.test(sql)) return [{ d: '2026-08-29' }];
        return [];
      });
      const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query };
      const plan = { postedPrincipal: 49167.31, postedInterest, postedPenal: 0, finalClosureAmount: 49167.31 + postedInterest, quotedOn: '2026-08-29', adjustPayrollLag: false };
      const svc: any = Object.create(LoanEarlyClosureHoldService.prototype);
      Object.assign(svc, {
        dataSource: { query, createQueryRunner: () => qr }, loanRepayment: { executeEarlyClosure: jest.fn(async () => ({ plan })) },
        sequenceGenerator: { getNextVoucherNumber: async () => 'VCH1' }, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        ensureTable: async () => undefined, assertClosureDateAllowed: async () => undefined, nextId: async () => 1, principalHead: () => 'A1002',
      });
      await svc.create({ mbno: '5', loancaseno: '77', loantype: 'RLN' }, 'u');
      return rows;
    };
    it('posts the paise as a small debit of the interest head, so the voucher balances', async () => {
      const rows = await create(-0.31);
      expect(rows.map((r) => [r.type, r.amount])).toEqual([['R', 49167.31], ['DR', 0.31], ['DR', 49167]]);
    });
    it('a rupee or more below zero is still refused', async () => { await expect(create(-1)).rejects.toThrow(/negative figure/); });
  });
});
