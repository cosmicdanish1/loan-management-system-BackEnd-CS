import { LedgerPostingService } from '../../../src/modules/transaction/services-v2/ledger-posting.service';

const summaryRow = (over: Partial<Record<string, any>> = {}) => ({
  mbno: 1001, totaldemand: '1000', balance_for_month: '600',
  principal: '700', interest: '200', savings: '100', member_name: 'Asha Patil', ...over,
});

const build = (rows: any[] = [summaryRow()]) => {
  const dataSource: any = {
    query: jest.fn().mockResolvedValue(rows),
    createQueryRunner: jest.fn(),
  };
  const demand: any = { count: jest.fn() };
  const service = new LedgerPostingService(demand, dataSource);
  return { service, dataSource };
};

const runner = (over: Record<string, any> = {}) => {
  const qr: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(async (sql: string, params?: any[]) => {
      if (/MAX\(trans_no\)/.test(sql)) return [{ next_no: '41', next_ledger_id: '91' }];
      return over.query ? over.query(sql, params) : [];
    }),
  };
  return qr;
};

describe('LedgerPostingService summary', () => {
  it('returns nothing for an unknown month or year without querying', async () => {
    const { service, dataSource } = build();
    await expect(service.getSummary({ month: 'XYZ', year: '2026', branch: '' })).resolves.toEqual([]);
    await expect(service.getSummary({ month: 'JAN', year: 'abc', branch: '' })).resolves.toEqual([]);
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  // ES-624: balance_for_month is the UNPAID amount (the importer / generator set it to the total, posting clears it), not
  // a short recovery. A month waiting to be posted has balance = total, and the amounts posted are what payroll recovered.
  it('ES-624: the payroll amount of a month waiting to be posted is entirely received, even though balance_for_month still holds the unpaid total', async () => {
    const { service } = build([summaryRow({ balance_for_month: '1000' })]);
    const [member] = await service.getSummary({ month: 'JAN', year: '2026', branch: '' });

    expect(member.memberNo).toBe('1001');
    expect(member.memberName).toBe('Asha Patil');
    expect(member.heads).toEqual([
      { code: 'PRINCIPAL', headName: 'Loan Principal', balance: 0, demandSend: 700, demandReceived: 700, shortRecovery: 0 },
      { code: 'INTEREST', headName: 'Loan Interest', balance: 0, demandSend: 200, demandReceived: 200, shortRecovery: 0 },
      { code: 'SAVINGS', headName: 'Savings Contribution', balance: 0, demandSend: 100, demandReceived: 100, shortRecovery: 0 },
    ]);
    expect(member.totalSend).toBe(1000);
    expect(member.totalReceived).toBe(1000); // the window posts only when send = received, so this month can be posted
    expect(member.totalShort).toBe(0);
  });

  it('falls back to the total demand as principal when the component columns are empty', async () => {
    const { service } = build([summaryRow({ principal: '0', interest: '0', savings: '0' })]);
    const [member] = await service.getSummary({ month: 'JAN', year: '2026', branch: '' });
    expect(member.heads).toEqual([
      expect.objectContaining({ code: 'PRINCIPAL', demandSend: 1000 }),
    ]);
  });

  it('adds the branch condition as a bound parameter', async () => {
    const { service, dataSource } = build();
    await service.getSummary({ month: 'FEB', year: '2026', branch: '12' });
    const [sql, params] = dataSource.query.mock.calls[0];
    expect(sql).toContain('dm.officeno::text = $3');
    expect(params).toEqual([2, 2026, '12']);
  });

  it('labels a member with no name row by member number', async () => {
    const { service } = build([summaryRow({ member_name: '' })]);
    const [member] = await service.getSummary({ month: 'JAN', year: '2026', branch: '' });
    expect(member.memberName).toBe('Member 1001');
  });
});

describe('LedgerPostingService posting', () => {
  it('refuses invalid parameters before opening a transaction', async () => {
    const { service, dataSource } = build();
    await expect(service.postUpdate({ month: 'XYZ', year: '2026', head: 'Loan Interest', totalAmount: 10, recordCount: 1 })).rejects.toThrow(/Invalid parameters for ledger posting: month must be JAN to DEC/);
    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('rolls back when the posted total does not match the pending demand', async () => {
    const { service, dataSource } = build();
    const qr = runner();
    dataSource.createQueryRunner.mockReturnValue(qr);

    await expect(service.postUpdate({
      month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 900, recordCount: 1,
    })).rejects.toThrow(/does not match pending demand/);

    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
    expect(qr.release).toHaveBeenCalled();
  });

  it('ES-1070: refuses a month that has not started yet', async () => {
    const { service, dataSource } = build();
    const qr = runner();
    dataSource.createQueryRunner.mockReturnValue(qr);
    await expect(service.postUpdate({ month: 'JAN', year: '2099', head: 'x', totalAmount: 10, recordCount: 1 })).rejects.toThrow(/has not started yet/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
  });

  // ES-414: the summary is read on the posting's own transaction (under the month lock), and every head of the
  // demand is posted with its own amount, not the whole total under the one head named in the request.
  const zeroRec = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0', savings: '0', total: '0' };
  // rows of the loan / deposit recovery queries (FROM demand_master WHERE ...) go next to the summary rows (FROM demand_master dm)
  const postingRunner = (rows: any[], recovery: any[] = []) => runner({ query: (sql: string) => (/FROM demand_master dm/.test(sql) ? rows : /FROM demand_master\s+WHERE/.test(sql) ? recovery : []) });

  it('posts one DR/CR pair per demand head, advances ids and marks the demand as posted', async () => {
    const { service, dataSource } = build();
    const qr = postingRunner([summaryRow()], [{ mbno: 1001, ...zeroRec, rln_p: '700', rln_i: '200', total: '1000' }]);
    dataSource.createQueryRunner.mockReturnValue(qr);

    const result = await service.postUpdate({
      month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 1000, recordCount: 1,
    });

    expect(result).toMatchObject({ success: true, totalPosted: 1000, recordCount: 1 });
    expect(result.voucherNo).toBe('G00001');
    expect(dataSource.query).not.toHaveBeenCalled(); // nothing read outside the transaction

    const insertParams = qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger'));
    // ES-830: loan principal and interest are credited per member to the loan type's head and interest income head, the cash
    // is debited once per kind on Cash In Hand (CINH); the savings part is credited per member (see the deposits test below)
    expect(insertParams).toHaveLength(4);
    expect(insertParams.map(([, p]: any) => [p[2], p[3], p[4], p[5], p[6]])).toEqual([
      ['CR', 'A1002', 1001, 'RLN', 700], ['CR', 'I1013', 1001, 'OTH', 200], ['DR', 'A1001', 0, 'CINH', 700], ['DR', 'A1001', 0, 'CINH', 200],
    ]);
    expect(insertParams.map(([, p]: any) => p[0])).toEqual([41, 42, 43, 44]);
    expect(insertParams.every(([, p]: any) => p[7] === 'G00001')).toBe(true);

    const update = qr.query.mock.calls.find(([sql]: any) => String(sql).startsWith('UPDATE demand_master'));
    expect(update[0]).toContain("demand_posted = 'Y'");
    // ES-624: the posted month is no longer unpaid
    expect(update[0]).toContain('balance_for_month = 0');
    expect(qr.commitTransaction).toHaveBeenCalled();
  });

  it('credits the deposit part of the payroll to each member (RD+CD to L1004, MD to L1002, share to L1001) and raises the stored balances', async () => {
    const { service, dataSource } = build();
    const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0' };
    const depositRows = [{ mbno: 1001, ...zero, cd: '600', md: '25', shr: '15' }, { mbno: 1002, ...zero, cd: '400', md: '0', shr: '0' }];
    const qr = runner({
      query: (sql: string) => {
        if (/FROM demand_master dm/.test(sql)) return [summaryRow()];
        if (/FROM demand_master\s+WHERE/.test(sql)) return depositRows;
        if (/UPDATE member_balances/.test(sql)) return [[], 1];
        return [];
      },
    });
    dataSource.createQueryRunner.mockReturnValue(qr);
    await service.postUpdate({ month: 'JAN', year: '2026', head: 'Savings', totalAmount: 1000, recordCount: 2 });

    const ledger = qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger')).map(([, p]: any) => [p[2], p[3], p[4], p[5], p[6]]);
    // per member lines carry the member number; each head's DR is one line with member 0
    expect(ledger).toEqual(expect.arrayContaining([
      ['CR', 'L1004', 1001, 'CD', 600], ['CR', 'L1004', 1002, 'CD', 400], ['DR', 'A1001', 0, 'CINH', 1000],
      ['CR', 'L1002', 1001, 'MD', 25], ['DR', 'A1001', 0, 'CINH', 25],
      ['CR', 'L1001', 1001, 'SHR', 15], ['DR', 'A1001', 0, 'CINH', 15],
    ]));
    expect(ledger.some((l) => l[1] === 'L1001' && l[2] === 0)).toBe(false); // no lump on L1001 / member 0
    const bal = qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('UPDATE member_balances SET compulsory_deposit'));
    expect(bal.map(([, p]: any) => [p[0], p[1]])).toEqual([[600, '1001'], [400, '1002']]);
    expect(qr.query.mock.calls.some(([sql]: any) => /UPDATE member_balances SET frsbalance/.test(String(sql)))).toBe(true);
    expect(qr.query.mock.calls.some(([sql]: any) => /UPDATE member_balances SET shares/.test(String(sql)))).toBe(true);
    expect(qr.commitTransaction).toHaveBeenCalled();
  });

  // ES-589: FRS1 = MD (L1002) and FRS2 = MD1 (L1045); the payroll's MD1 used to be ignored by the posting
  it('ES-589: counts MD1 in the savings of the summary', async () => {
    const { service, dataSource } = build();
    await service.getSummary({ month: 'JAN', year: '2026', branch: '' });
    expect(String(dataSource.query.mock.calls[0][0])).toContain('COALESCE(dm.md1_amount,0)');
  });

  it('ES-589: credits MD1 to each member on L1045 (acc type MD1) with its cash DR, and raises the FRS balance by MD + MD1', async () => {
    const { service, dataSource } = build();
    const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0' };
    const depositRows = [
      { mbno: 130023132, ...zero, cd: '200', md: '8', md1: '17', shr: '0' },
      { mbno: 130033277, ...zero, cd: '200', md: '2', md1: '0', shr: '0' }, // a member with no MD1: no MD1 line
    ];
    const qr = runner({
      query: (sql: string) => {
        if (/FROM demand_master dm/.test(sql)) return [summaryRow({ totaldemand: '427', principal: '0', interest: '0', savings: '427' })];
        if (/FROM demand_master\s+WHERE/.test(sql)) return depositRows;
        if (/UPDATE member_balances/.test(sql)) return [[], 1];
        return [];
      },
    });
    dataSource.createQueryRunner.mockReturnValue(qr);
    const result: any = await service.postUpdate({ month: 'NOV', year: '2026', head: 'Savings', totalAmount: 427, recordCount: 2 });

    const ledger = qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger')).map(([, p]: any) => [p[2], p[3], p[4], p[5], p[6]]);
    expect(ledger).toEqual(expect.arrayContaining([
      ['CR', 'L1045', 130023132, 'MD1', 17], ['DR', 'A1001', 0, 'CINH', 17],
      ['CR', 'L1002', 130023132, 'MD', 8], ['CR', 'L1002', 130033277, 'MD', 2],
    ]));
    expect(ledger.filter((l) => l[1] === 'L1045')).toHaveLength(1);
    expect(result.heads).toEqual(expect.arrayContaining([expect.objectContaining({ head: 'Monthly Deposit 2 (FRS 2)', amount: 17 })]));
    // the one stored FRS balance moves by MD and by MD1 (8 + 17 for the first member)
    const frs = qr.query.mock.calls.filter(([sql]: any) => /^UPDATE member_balances SET frsbalance/.test(String(sql))).map(([, p]: any) => [p[0], p[1]]);
    expect(frs).toEqual(expect.arrayContaining([[8, '130023132'], [17, '130023132'], [2, '130033277']]));
    // every voucher leg balances: DR total = CR total
    const sum = (t: string) => qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger') && String(sql).includes(`'${t}'`))
      .reduce((s: number, [, p]: any) => s + p[4], 0);
    expect(sum('DR')).toBe(sum('CR'));
  });

  it('takes the month lock before reading the pending demand', async () => {
    const { service, dataSource } = build();
    const qr = postingRunner([summaryRow()]);
    dataSource.createQueryRunner.mockReturnValue(qr);
    await service.postUpdate({ month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 1000, recordCount: 1 });
    const sqls = qr.query.mock.calls.map(([sql]: any) => String(sql));
    const lock = sqls.findIndex((q: string) => /pg_advisory_xact_lock/.test(q));
    const read = sqls.findIndex((q: string) => /FROM demand_master dm/.test(q));
    expect(lock).toBeGreaterThan(-1); expect(lock).toBeLessThan(read);
    expect(qr.query.mock.calls[lock][1]).toEqual(['demand_posting:1:2026']);
  });

  it('uses totalOfficeAmount when supplied and posts only the heads that have an amount', async () => {
    const { service, dataSource } = build();
    const qr = postingRunner([summaryRow({ totaldemand: '500', balance_for_month: '500', principal: '500', interest: '0', savings: '0' })], [{ mbno: 1001, ...zeroRec, rln_p: '500', total: '500' }]);
    dataSource.createQueryRunner.mockReturnValue(qr);

    await service.postUpdate({
      month: 'JAN', year: '2026', head: 'Savings', totalAmount: 1, totalOfficeAmount: 500, recordCount: 1,
    });

    const insertParams = qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger'));
    expect(insertParams).toHaveLength(2);
    expect(insertParams[0][1]).toEqual(expect.arrayContaining(['CR', 'A1002', 1001, 'RLN', 500])); // ES-830
    expect(insertParams[1][1]).toEqual(expect.arrayContaining(['DR', 'A1001', 0, 'CINH', 500]));
  });
});

// ES-447: the recovered loan money must also reach the loans (balance, member balance, repayment ledger), in the same
// transaction as the GL rows, before the demand is marked posted.
describe('LedgerPostingService loan recovery (ES-447)', () => {
  const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0' };
  const recoveryRow = (over: Partial<Record<string, any>> = {}) => ({ mbno: 1001, ...zero, rln_p: '700', rln_i: '200', ...over });

  const make = (recoveryRows: any[], loans: any[]) => {
    const dataSource: any = { query: jest.fn().mockResolvedValue([]), createQueryRunner: jest.fn() };
    const service = new LedgerPostingService({ count: jest.fn() } as any, dataSource);
    const qr = runner({
      query: (sql: string, params?: any[]) => {
        if (/FROM demand_master dm/.test(sql)) return [summaryRow()];
        if (/FROM demand_master\s+WHERE/.test(sql)) return recoveryRows;
        // the real query filters by loan type when it is asked for one (second parameter) and returns every active loan otherwise
        if (/FROM loan_master/.test(sql)) return params?.[1] ? loans.filter((l) => l.loantype === params[1]) : loans;
        return [];
      },
    });
    dataSource.createQueryRunner.mockReturnValue(qr);
    return { service, qr };
  };
  const post = (service: LedgerPostingService) => service.postUpdate({ month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 1000, recordCount: 1 });
  const calls = (qr: any, re: RegExp) => qr.query.mock.calls.filter(([sql]: any) => re.test(String(sql)));

  it('applies the recovered principal to the loan, reduces the member balance and writes a SYSTEM-BULK DEMAND row', async () => {
    const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
    const result: any = await post(service);

    const [loanUpdate] = calls(qr, /^UPDATE loan_master SET balance/);
    expect(loanUpdate[1]).toEqual([700, '10', '1001', 'RLN']);
    const [balanceUpdate] = calls(qr, /^UPDATE member_balances SET regularloan/);
    expect(balanceUpdate[1]).toEqual([700, '1001']);
    const [repayment] = calls(qr, /^INSERT INTO loan_repayment_ledger/);
    expect(repayment[0]).toContain("'SYSTEM-BULK', 'DEMAND'");
    expect(repayment[1]).toEqual([1001, '10', 'RLN', 1, 2026, 900, 700, 200, 'G00001', 'Bulk Demand Recovery Posting', expect.any(String), false]); // ES-615: dated on the posting day
    expect(result.loanRecovery).toEqual({ members: 1, loanCases: 1, principal: 700, interest: 200, unappliedPrincipal: 0, unappliedInterest: 0 });
  });

  it('ES-1034: after the commit every loan that received money is announced to the observers (early-closure hold), once each', async () => {
    const { loanPaymentObservers } = require('../../../src/modules/shared/utils/loan-payment-hooks');
    const seen: string[] = [];
    const obs = async (m: string, c: string) => { seen.push(m + '|' + c); };
    loanPaymentObservers.push(obs);
    try {
      const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
      const result: any = await post(service);
      expect(seen).toEqual(['1001|10']);
      expect(qr.commitTransaction).toHaveBeenCalled();
      expect(result.loanRecovery.touched).toBeUndefined();
    } finally { loanPaymentObservers.splice(loanPaymentObservers.indexOf(obs), 1); }
  });

  it('applies principal oldest loan first and splits the interest in proportion', async () => {
    const { service, qr } = make([recoveryRow()], [
      { loancaseno: '10', loantype: 'RLN', balance: '300' },
      { loancaseno: '11', loantype: 'RLN', balance: '1000' },
    ]);
    await post(service);

    const updates = calls(qr, /^UPDATE loan_master SET balance/).map(([, p]: any) => [p[1], p[0]]);
    expect(updates).toEqual([['10', 300], ['11', 400]]);
    const rows = calls(qr, /^INSERT INTO loan_repayment_ledger/).map(([, p]: any) => [p[1], p[6], p[7]]);
    expect(rows).toEqual([['10', 300, 85.71], ['11', 400, 114.29]]); // interest adds up to exactly 200
  });

  it('never applies more principal than the loans owe', async () => {
    const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '200' }]);
    const result: any = await post(service);
    expect(calls(qr, /^UPDATE loan_master SET balance/)[0][1][0]).toBe(200);
    expect(result.loanRecovery.principal).toBe(200);
    expect(result.loanRecovery.unappliedPrincipal).toBe(500); // the other 500 is reported, not lost silently
  });

  it('records interest-only recovery against the oldest case without touching the balance', async () => {
    const { service, qr } = make([recoveryRow({ rln_p: '0', rln_i: '150' })], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
    await post(service);
    expect(calls(qr, /^UPDATE loan_master SET balance/)).toHaveLength(0);
    expect(calls(qr, /^UPDATE member_balances/)).toHaveLength(0);
    expect(calls(qr, /^INSERT INTO loan_repayment_ledger/)[0][1].slice(5, 8)).toEqual([150, 0, 150]);
  });

  it('writes nothing to the loans when the member has no active loan of that type', async () => {
    const { service, qr } = make([recoveryRow()], []);
    const result: any = await post(service);
    expect(calls(qr, /^UPDATE loan_master/)).toHaveLength(0);
    expect(calls(qr, /^INSERT INTO loan_repayment_ledger/)).toHaveLength(0);
    // the ledger took it all, no loan could: nothing is hidden (ES-590)
    expect(result.loanRecovery).toEqual({ members: 0, loanCases: 0, principal: 0, interest: 0, unappliedPrincipal: 700, unappliedInterest: 200 });
    expect(result.message).toContain('Not applied to any loan: principal ₹700.00, interest ₹200.00');
  });

  // ES-590: the payroll file has one interest column and the demand rows keep all of it under the regular loan, so a
  // member with only an emergency loan has interest of a type without an active loan. It must reach a loan.
  it('ES-590: interest of a type without an active loan goes to the member\'s emergency loan (one repayment row)', async () => {
    const { service, qr } = make([recoveryRow({ rln_p: '0', rln_i: '2605', aln_p: '4166', aln_i: '0' })], [{ loancaseno: '20', loantype: 'ALN', balance: '30000' }]);
    const result: any = await post(service);
    const rows = calls(qr, /^INSERT INTO loan_repayment_ledger/);
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toEqual([1001, '20', 'ALN', 1, 2026, 6771, 4166, 2605, 'G00001', 'Bulk Demand Recovery Posting', expect.any(String), false]); // ES-615: dated on the posting day
    expect(calls(qr, /^UPDATE loan_master SET balance/)[0][1]).toEqual([4166, '20', '1001', 'ALN']); // only the principal moves the balance
    expect(result.loanRecovery).toEqual({ members: 1, loanCases: 1, principal: 4166, interest: 2605, unappliedPrincipal: 0, unappliedInterest: 0 });
    expect(result.message).not.toContain('Not applied');
  });

  it('ES-590: the orphan interest is added to the loan that got principal, not written as a second row', async () => {
    const { service, qr } = make(
      [recoveryRow({ rln_p: '700', rln_i: '0', aln_p: '0', aln_i: '100' })],
      [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }], // no emergency loan
    );
    await post(service);
    const rows = calls(qr, /^INSERT INTO loan_repayment_ledger/);
    expect(rows).toHaveLength(1);
    expect(rows[0][1].slice(1, 3)).toEqual(['10', 'RLN']);
    expect(rows[0][1].slice(5, 8)).toEqual([800, 700, 100]);
  });

  it('ES-590: interest alone, with no loan of its own type, goes to the member\'s oldest active loan of any type', async () => {
    const { service, qr } = make([recoveryRow({ rln_p: '0', rln_i: '150' })], [{ loancaseno: '20', loantype: 'ALN', balance: '3000' }]);
    const result: any = await post(service);
    const rows = calls(qr, /^INSERT INTO loan_repayment_ledger/);
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toEqual([1001, '20', 'ALN', 1, 2026, 150, 0, 150, 'G00001', 'Bulk Demand Recovery Posting', expect.any(String), false]); // ES-615: dated on the posting day
    expect(calls(qr, /^UPDATE loan_master SET balance/)).toHaveLength(0);
    expect(result.loanRecovery.unappliedInterest).toBe(0);
  });

  it('ES-590: with no active loan at all the interest is reported as not applied, never dropped silently', async () => {
    const { service, qr } = make([recoveryRow({ rln_p: '0', rln_i: '150' })], []);
    const result: any = await post(service);
    expect(calls(qr, /^INSERT INTO loan_repayment_ledger/)).toHaveLength(0);
    expect(result.loanRecovery.unappliedInterest).toBe(150);
    expect(result.message).toContain('interest ₹150.00');
  });

  it('moves the emergency loan balance for an ALN recovery', async () => {
    const { service, qr } = make([recoveryRow({ rln_p: '0', rln_i: '0', aln_p: '500', aln_i: '50' })], [{ loancaseno: '20', loantype: 'ALN', balance: '3000' }]);
    await post(service);
    expect(calls(qr, /^UPDATE member_balances SET emergency_loan_balance/)).toHaveLength(1);
    expect(calls(qr, /^UPDATE member_balances SET regularloan/)).toHaveLength(0);
  });

  it('locks the loan rows so a manual repayment on the same loan waits', async () => {
    const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
    await post(service);
    expect(calls(qr, /FROM loan_master/)[0][0]).toMatch(/FOR UPDATE/);
    expect(calls(qr, /FROM demand_master\s+WHERE/)[0][0]).toMatch(/FOR UPDATE/);
  });

  it('runs inside the posting transaction, before the demand is marked posted', async () => {
    const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
    await post(service);
    const order = qr.query.mock.calls.map(([sql]: any) => String(sql));
    const repaymentAt = order.findIndex((s: string) => s.startsWith('INSERT INTO loan_repayment_ledger'));
    const postedAt = order.findIndex((s: string) => s.startsWith('UPDATE demand_master'));
    expect(repaymentAt).toBeGreaterThan(-1);
    expect(repaymentAt).toBeLessThan(postedAt);
    expect(qr.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('rolls everything back when a loan write fails (no half-applied month)', async () => {
    const { service, qr } = make([recoveryRow()], [{ loancaseno: '10', loantype: 'RLN', balance: '5000' }]);
    const base = qr.query.getMockImplementation();
    qr.query.mockImplementation(async (sql: string, params?: any[]) => {
      if (/^INSERT INTO loan_repayment_ledger/.test(String(sql))) throw new Error('disk full');
      return base(sql, params);
    });
    await expect(post(service)).rejects.toThrow(/disk full/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
  });
});

// ES-503: the G voucher number no longer comes from the last 5 digits of trans_no.
describe('LedgerPostingService voucher number (ES-503)', () => {
  const run = async (transNo: string, lastG: string) => {
    const { service, dataSource } = build();
    const qr = runner({ query: (sql: string) => (/FROM demand_master dm/.test(sql) ? [summaryRow()] : /FROM voucher_master/.test(sql) ? [{ last: lastG }] : []) });
    qr.query = jest.fn(async (sql: string) => {
      if (/MAX\(trans_no\)/.test(sql)) return [{ next_no: transNo, next_ledger_id: '91' }];
      if (/FROM demand_master dm/.test(sql)) return [summaryRow()];
      if (/FROM voucher_master/.test(sql)) return [{ last: lastG }];
      return [];
    });
    dataSource.createQueryRunner.mockReturnValue(qr);
    return service.postUpdate({ month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 1000, recordCount: 1 });
  };

  it('two postings whose trans_no end in the same 5 digits get different voucher numbers', async () => {
    const a = await run('107429', 'G00010');
    const b = await run('207429', 'G00011');
    expect(a.voucherNo).toBe('G00011');
    expect(b.voucherNo).toBe('G00012');
    expect(a.voucherNo).not.toBe(b.voucherNo);
  });

  it('the counter does not wrap after G99999', async () => {
    const r = await run('5', 'G99999');
    expect(r.voucherNo).toBe('G100000');
  });
});

describe('LedgerPostingService postUpdate empty body (ES-763)', () => {
  it('an empty body is refused with a 400 that names every missing field, and nothing is opened', async () => {
    const { service, dataSource } = build();
    const err: any = await service.postUpdate({} as any).catch(e => e);
    expect(err.getStatus()).toBe(400);
    expect(err.message).toMatch(/month must be JAN to DEC/);
    expect(err.message).toMatch(/year must be a 4-digit year/);
    expect(err.message).toMatch(/must be greater than 0/);
    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });
});

// ES-830: the recovered loan money is posted to the loan head of each member's loan type and its interest income head
describe('LedgerPostingService loan heads (ES-830)', () => {
  const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0', savings: '0', total: '0' };
  const run = async (recovery: any[], total: number) => {
    const dataSource: any = { query: jest.fn().mockResolvedValue([]), createQueryRunner: jest.fn() };
    const service = new LedgerPostingService({ count: jest.fn() } as any, dataSource);
    const qr = runner({ query: (sql: string) => (/FROM demand_master dm/.test(sql) ? [summaryRow({ totaldemand: String(total), principal: String(total), interest: '0', savings: '0' })] : /FROM demand_master\s+WHERE/.test(sql) ? recovery : []) });
    dataSource.createQueryRunner.mockReturnValue(qr);
    await service.postUpdate({ month: 'JAN', year: '2026', head: 'x', totalAmount: total, recordCount: 1 });
    return qr.query.mock.calls.filter(([sql]: any) => String(sql).startsWith('INSERT INTO ledger')).map(([, p]: any) => [p[2], p[3], p[4], p[5], p[6]]);
  };
  it('regular loan: A1002 / I1013; emergency loan: A1047 / I1014; never the bond (A1003) or G.S.L.I (L1028) heads', async () => {
    const led = await run([{ mbno: 7, ...zero, rln_p: '300', rln_i: '20', aln_p: '40', aln_i: '2' }], 362);
    expect(led).toEqual(expect.arrayContaining([
      ['CR', 'A1002', 7, 'RLN', 300], ['CR', 'I1013', 7, 'OTH', 20], ['CR', 'A1047', 7, 'ALN', 40], ['CR', 'I1014', 7, 'OTH', 2],
    ]));
    expect(led.some((l) => l[1] === 'A1003' || l[1] === 'L1028')).toBe(false);
  });
  it('the cash debit is on Cash In Hand with acc type CINH and equals the credits', async () => {
    const led = await run([{ mbno: 7, ...zero, rln_p: '300', rln_i: '20', aln_p: '40', aln_i: '2' }], 362);
    const sum = (t: string) => led.filter((l) => l[0] === t).reduce((s, l) => s + (l[4] as number), 0);
    expect(led.filter((l) => l[0] === 'DR').every((l) => l[1] === 'A1001' && l[3] === 'CINH')).toBe(true);
    expect(sum('DR')).toBe(362); expect(sum('CR')).toBe(362);
  });
  it('a row with only a total and no split is posted as regular-loan principal', async () => {
    const led = await run([{ mbno: 7, ...zero, total: '500' }], 500);
    expect(led).toEqual([['CR', 'A1002', 7, 'RLN', 500], ['DR', 'A1001', 0, 'CINH', 500]]);
  });
});

// ES-831: the posting leaves a voucher header, a cash book line and the G number on the demand rows
describe('LedgerPostingService voucher trail (ES-831)', () => {
  const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0', savings: '0', total: '0' };
  const run = async () => {
    const dataSource: any = { query: jest.fn().mockResolvedValue([]), createQueryRunner: jest.fn() };
    const service = new LedgerPostingService({ count: jest.fn() } as any, dataSource);
    const qr = runner({ query: (sql: string) => (/FROM demand_master dm/.test(sql) ? [summaryRow({ totaldemand: '500', principal: '500', interest: '0', savings: '0' })] : /FROM demand_master\s+WHERE/.test(sql) ? [{ mbno: 7, ...zero, rln_p: '500', total: '500' }] : /MAX\(id\)/.test(sql) ? [{ n: '12' }] : []) });
    dataSource.createQueryRunner.mockReturnValue(qr);
    const res = await service.postUpdate({ month: 'JAN', year: '2026', head: 'x', totalAmount: 500, recordCount: 1 });
    return { res, calls: qr.query.mock.calls as any[][] };
  };
  it('writes a POSTED vouchers header for the G number with the posted total', async () => {
    const { res, calls } = await run();
    const v = calls.find(([sql]) => /INSERT INTO vouchers/.test(sql))!;
    expect(v).toBeTruthy();
    expect(v[1][0]).toBe(12); expect(v[1][1]).toBe(res.voucherNo); expect(v[1][3]).toBe(500);
    expect(String(v[0])).toContain("'POSTED'");
    expect(v[1][5]).toMatch(/^PAYROLL_POSTING:1\/2026$/);
  });
  it('writes the cash received to the cash book on Cash In Hand under the same voucher number', async () => {
    const { res, calls } = await run();
    const c = calls.find(([sql]) => /INSERT INTO tblcashbook/.test(sql))!;
    expect(c).toBeTruthy();
    expect(c[1][0]).toBe('A1001'); expect(c[1][2]).toBe(500); expect(c[1][4]).toBe(res.voucherNo);
  });
  it('writes the G number on the demand rows it marks posted', async () => {
    const { res, calls } = await run();
    const u = calls.find(([sql]) => /UPDATE demand_master SET demand_posted/.test(sql))!;
    expect(String(u[0])).toContain('receipt_vchr_no =');
    expect(u[1]).toContain(res.voucherNo);
  });
});

// ES-1011 / ES-1043: payroll repaying a Loan Against RD (ELN).
describe('LedgerPostingService Loan Against RD by payroll (ES-1011, ES-1043)', () => {
  const zero = { rln_p: '0', rln_i: '0', eln_p: '0', eln_i: '0', aln_p: '0', aln_i: '0', mln_p: '0', mln_i: '0' };
  const make = (recoveryRows: any[], loans: any[]) => {
    const state = loans.map((l) => ({ ...l }));
    const dataSource: any = { query: jest.fn().mockResolvedValue([]), createQueryRunner: jest.fn() };
    const service = new LedgerPostingService({ count: jest.fn() } as any, dataSource);
    const qr = runner({
      query: (sql: string, params?: any[]) => {
        if (/FROM demand_master dm/.test(sql)) return [summaryRow()];
        if (/FROM demand_master\s+WHERE/.test(sql)) return recoveryRows;
        if (/^UPDATE loan_master SET balance/.test(sql.trim())) {
          const l = state.find((x) => x.loancaseno === params![1]);
          if (l) l.balance = String(Math.max(0, Number(l.balance) - Number(params![0])));
          return [];
        }
        if (/SELECT CAST\(balance AS numeric\) AS balance FROM loan_master WHERE loancaseno/.test(sql)) {
          const l = state.find((x) => x.loancaseno === params![0]);
          return l ? [{ balance: l.balance }] : [];
        }
        if (/FROM loan_master/.test(sql)) return state.filter((l) => l.loantype === params![1] && Number(l.balance) > 0);
        return [];
      },
    });
    dataSource.createQueryRunner.mockReturnValue(qr);
    return { service, qr };
  };
  const post = (service: LedgerPostingService) => service.postUpdate({ month: 'JAN', year: '2026', head: 'Loan Interest', totalAmount: 1000, recordCount: 1 });
  const calls = (qr: any, re: RegExp) => qr.query.mock.calls.filter(([sql]: any) => re.test(String(sql)));

  it('ES-1043: the E/LOAN money (stored under ALN) reduces the member\'s ELN loan when the member has no ALN loan', async () => {
    const { service, qr } = make([{ mbno: 1001, ...zero, aln_p: '3333.33', aln_i: '188' }], [{ loancaseno: '889401', loantype: 'ELN', balance: '40000' }]);
    const result: any = await post(service);
    const [upd] = calls(qr, /^UPDATE loan_master SET balance/);
    expect(upd[1]).toEqual([3333.33, '889401', '1001', 'ELN']);
    expect(calls(qr, /^UPDATE member_balances SET emergency_loan_balance/)[0][1]).toEqual([3333.33, '1001']);
    expect(result.loanRecovery.principal).toBe(3333.33);
    expect(result.loanRecovery.unappliedPrincipal).toBe(0);
  });

  it('ES-1043: a member who HAS an ALN loan still pays that one, the ELN loan is not touched', async () => {
    const { service, qr } = make([{ mbno: 1001, ...zero, aln_p: '1000', aln_i: '10' }], [
      { loancaseno: '5', loantype: 'ALN', balance: '5000' }, { loancaseno: '6', loantype: 'ELN', balance: '40000' }]);
    await post(service);
    expect(calls(qr, /^UPDATE loan_master SET balance/).map(([, p]: any) => p[1])).toEqual(['5']);
  });

  it('ES-1011: an ELN loan repaid to zero releases its RD lien in the same transaction', async () => {
    const { service, qr } = make([{ mbno: 1001, ...zero, eln_p: '500' }], [{ loancaseno: '77', loantype: 'ELN', balance: '500' }]);
    await post(service);
    const rel = calls(qr, /^UPDATE rd_lien SET status = 'RELEASED'/);
    expect(rel).toHaveLength(1);
    expect(rel[0][1]).toEqual(['77']);
  });

  it('ES-1011: an ELN loan that still owes money keeps its lien', async () => {
    const { service, qr } = make([{ mbno: 1001, ...zero, eln_p: '500' }], [{ loancaseno: '77', loantype: 'ELN', balance: '900' }]);
    await post(service);
    expect(calls(qr, /^UPDATE rd_lien/)).toHaveLength(0);
  });

  it('ES-1011: a regular loan repaid to zero does not touch rd_lien', async () => {
    const { service, qr } = make([{ mbno: 1001, ...zero, rln_p: '500' }], [{ loancaseno: '78', loantype: 'RLN', balance: '500' }]);
    await post(service);
    expect(calls(qr, /rd_lien/)).toHaveLength(0);
  });
});
