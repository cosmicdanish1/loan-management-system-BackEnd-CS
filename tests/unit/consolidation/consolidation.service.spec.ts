import { ConsolidationService } from '../../../src/modules/consolidation/consolidation.service';

const row = (over: Partial<Record<string, any>>) => ({
  ledgerid: 1, head_code: 'L1001', head_name: 'Savings', trans_type: 'CR', amount: '100',
  mb_no: '1001', member_name: 'Asha Patil', ...over,
});

const build = (opts: { rows?: any[]; opening?: any; move?: any } = {}) => {
  const transactions: any = {
    query: jest.fn()
      .mockResolvedValueOnce(opts.rows ?? [])
      .mockResolvedValueOnce([opts.opening ?? { balance: '1000' }])
      .mockResolvedValueOnce([opts.move ?? { cash_in: '100', cash_out: '40' }]),
  };
  const heads: any = { findOne: jest.fn() };
  const headOrder: any = { sortByHeadOrder: jest.fn(async (items) => items) };
  const service = new ConsolidationService(transactions, heads, headOrder);
  return { service, transactions, headOrder };
};

describe('ConsolidationService', () => {
  it('ES-701: lists every leg (cash, bank, cash-in-hand itself), CR under RECEIPT and DR under PAYMENT, one line per office', async () => {
    const { service, transactions, headOrder } = build({
      rows: [
        row({ ledgerid: 1, head_code: 'A1001', head_name: 'CASH IN HAND', trans_type: 'CR', amount: '12084', mb_no: '1001', office_no: '1', office_name: 'BHILAI' }),
        row({ ledgerid: 2, head_code: 'A1008', head_name: 'CURRENT ACCOUNT', trans_type: 'CR', amount: '3611393', mb_no: '1002', office_no: '1', office_name: 'BHILAI' }),
        row({ ledgerid: 3, head_code: 'A1008', head_name: 'CURRENT ACCOUNT', trans_type: 'CR', amount: '4418', mb_no: '0', office_no: null, office_name: null }),
        row({ ledgerid: 4, head_code: 'A1008', head_name: 'CURRENT ACCOUNT', trans_type: 'CR', amount: '100', mb_no: '1003', office_no: '2', office_name: 'POWER HOUSE' }),
        row({ ledgerid: 5, head_code: 'A1047', head_name: 'EMERGENCY LOAN', trans_type: 'DR', amount: '3627995', mb_no: '1001', office_no: '1', office_name: 'BHILAI' }),
      ],
      opening: { balance: '-100' },
    });
    const report = await service.getConsolidationReport({ date: '2026-08-20' } as any);
    // totals are the sums of the legs, as the legacy: Total Receipt = Total Payment on a balanced day
    expect(report.totalReceipts).toBe(3627995);
    expect(report.totalPayments).toBe(3627995);
    expect(report.totalCash).toBe(3627895);
    expect(report.closingBalance).toBe(-100); // closing = opening when the day balances
    const a1008 = report.receiptGroups.find((g: any) => g.headCode === 'A1008');
    expect(a1008.total).toBe(3615911);
    // offices in number order, Miscellineous last; the code column carries the office number
    expect(a1008.subEntries).toEqual([
      { mbNo: '1', memberName: 'BHILAI', amount: 3611393 },
      { mbNo: '2', memberName: 'POWER HOUSE', amount: 100 },
      { mbNo: '', memberName: 'Miscellineous', amount: 4418 },
    ]);
    expect(report.receiptGroups.map((g: any) => g.headCode)).toContain('A1001'); // the cash head is listed too
    expect(report.paymentGroups.map((g: any) => g.headCode)).toEqual(['A1047']);
    expect(headOrder.sortByHeadOrder).toHaveBeenCalledTimes(2);
    expect(transactions.query).toHaveBeenCalledTimes(3);
  });

  it('the query reads every leg of the day: no head or mode or voucher-number filter', async () => {
    const { service, transactions } = build({ rows: [] });
    await service.getConsolidationReport({ date: '2026-08-20' } as any);
    const sql = String(transactions.query.mock.calls[0][0]);
    expect(sql).not.toMatch(/l.code != 'A1001'/);
    expect(sql).not.toMatch(/modeofpay/);
    expect(sql).not.toMatch(/receipt_vchr_no/);
    expect(sql).toMatch(/division_master/);
  });

  it('the real cash movement is kept apart from the legacy totals', async () => {
    const { service } = build({ rows: [], opening: { balance: '1000' }, move: { cash_in: '40390', cash_out: '12084' } });
    const r = await service.getConsolidationReport({ date: '2026-08-20' } as any);
    expect(r).toMatchObject({ cashReceipts: 40390, cashPayments: 12084, cashClosingBalance: 1000 + 40390 - 12084 });
  });

  it('a leg whose member has no office is Miscellineous; a member with an office but no name row shows the office number', async () => {
    const { service } = build({ rows: [
      row({ ledgerid: 1, mb_no: '1005', office_no: null, office_name: null }),
      row({ ledgerid: 2, mb_no: '1006', office_no: '7', office_name: null, trans_type: 'DR' }),
    ] });
    const r = await service.getConsolidationReport({ date: '2026-08-20' } as any);
    expect(r.receiptGroups[0].subEntries[0]).toMatchObject({ mbNo: '', memberName: 'Miscellineous' });
    expect(r.paymentGroups[0].subEntries[0]).toMatchObject({ mbNo: '7', memberName: 'Office 7' });
  });

  it('falls back to the head code when headmaster has no name', async () => {
    const { service } = build({
      rows: [row({ head_code: 'Z9000', head_name: null })],
      move: { cash_in: '0', cash_out: '0' },
    });
    const report = await service.getConsolidationReport({ date: '2026-09-20' } as any);
    expect(report.receiptGroups[0]).toMatchObject({ headCode: 'Z9000', headName: 'Z9000' });
  });

  it('treats legacy R/P rows as receipts/payments like the Day Book does', async () => {
    const { service } = build({
      rows: [
        row({ ledgerid: 1, trans_type: 'R', amount: '30' }),
        row({ ledgerid: 2, trans_type: 'P', amount: '10' }),
      ],
      move: { cash_in: '30', cash_out: '10' },
    });

    const report = await service.getConsolidationReport({ date: '2026-09-20' } as any);

    expect(report.receiptGroups[0].total).toBe(30);
    expect(report.paymentGroups[0].total).toBe(10);
  });

  it('rejects an invalid date without querying', async () => {
    const { service, transactions } = build();
    await expect(service.getConsolidationReport({ date: '20/09/2026' } as any)).rejects.toThrow();
    expect(transactions.query).not.toHaveBeenCalled();
  });
});
