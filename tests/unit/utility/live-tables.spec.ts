import { NotFoundException, BadRequestException } from '@nestjs/common';
import { BalanceService } from '../../../src/modules/utility/services/balance.service';
import { DataConsistencyService } from '../../../src/modules/utility/services/data-consistency.service';
import { DataCorrectionService } from '../../../src/modules/utility/services/data-correction.service';

// ES-427: these services read member_master / member_balances / loan_master / ledger, not the empty ORM tables.
const dsFor = (answers: Array<[RegExp, any[]]>) => ({
  query: jest.fn(async (sql: string) => {
    for (const [re, rows] of answers) if (re.test(sql)) return rows;
    return [];
  }),
}) as any;

// ES-773: four checks share one pass over the ledger, grouped by member
const summaryRule = (rows: any[]): [RegExp, any[]] => [/FROM ledger GROUP BY mbno/, rows];
const MEMBER_LIST: [RegExp, any[]] = [/^SELECT mbno::text AS mbno FROM member_master$/, [{ mbno: '1' }]];
const MEMBER_LIST_9: [RegExp, any[]] = [/^SELECT mbno::text AS mbno FROM member_master$/, [{ mbno: '9' }]];
const CLEAN_SUMMARY = [{ mbno: '1', n: '5', dr: '100000', cr: '100000', net: '0', nonpos: '0' }];

const MEMBER = { mbno: '610026924', name: 'HEMOO YADAV', shares: '51700', compulsory_deposit: '100000', rd_amt: '75131' };

describe('BalanceService (live tables)', () => {
  it('adds shares and the CD/RD deposit (rd_amt is only the monthly amount) and subtracts open loans for a real member', async () => {
    const ds = dsFor([
      [/FROM member_master m/, [MEMBER]],
      [/FROM loan_master/, [{ total: '1473255' }]],
      [/MAX\(trans_date\)/, [{ last_date: new Date('2026-08-11') }]],
    ]);
    const r = await new BalanceService(ds).getMemberBalance({ memberId: 610026924 });
    expect(r).toMatchObject({ memberNumber: '610026924', shareBalance: 51700, totalDepositBalance: 100000, totalLoanBalance: 1473255, netBalance: -1321555 });
  });

  it('a member that does not exist is a 404, not a 500', async () => {
    await expect(new BalanceService(dsFor([])).getMemberBalance({ memberId: 1999999999 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an account type it does not support', async () => {
    await expect(new BalanceService(dsFor([])).getAccountBalance('xyz', 1)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a loan case number shared by two members instead of returning one of them (ES-391)', async () => {
    const ds = dsFor([[/FROM loan_master\s+WHERE loancaseno/, [{ loancaseno: '1494', mbno: '1', balance: '5' }, { loancaseno: '1494', mbno: '2', balance: '9' }]]]);
    await expect(new BalanceService(ds).getAccountBalance('loan', 1494)).rejects.toThrow('used by 2 members');
  });

  it('statement (all accounts, ES-921): each head gets its own opening, running balance and totals; the account-level figures are 0', async () => {
    const sqls: string[] = [];
    const ds: any = dsFor([
      [/FROM member_master m/, [MEMBER]],
      [/SUM\(CASE WHEN trans_type IN \('CR', 'R'\)/, [{ code: 'L1004', balance: '1000' }]],
      [/ORDER BY trans_date ASC/, [
        { trans_no: '1', code: 'L1004', trans_date: new Date('2025-02-01'), trans_type: 'CR', trans_amt: '500', receipt_vchr_no: 'R1', narration: 'a' },
        { trans_no: '2', code: 'L1004', trans_date: new Date('2025-03-01'), trans_type: 'DR', trans_amt: '200', receipt_vchr_no: 'P1', narration: 'b' },
      ]],
    ]);
    const original = ds.query;
    ds.query = jest.fn(async (sql: string, params?: any[]) => { sqls.push(String(sql)); return original(sql, params); });
    const r: any = await new BalanceService(ds).generateAccountStatement({ memberId: 610026924, fromDate: '2025-01-01', toDate: '2025-12-31' });
    expect(r.account).toMatchObject({ openingBalance: 0, closingBalance: 0 }); // no single balance across different heads
    expect(r.heads).toHaveLength(1);
    expect(r.heads[0]).toMatchObject({ headCode: 'L1004', openingBalance: 1000, closingBalance: 1300, totalDebits: 200, totalCredits: 500 });
    expect(r.summary).toEqual({ totalDebits: 200, totalCredits: 500, transactionCount: 2 });
    // the per-head openings query binds the From date as a parameter (a missing $ made it compare against the plain number 2)
    expect(sqls.find((q) => /GROUP BY code/.test(q))).toMatch(/trans_date < \$\d/);
  });

  it('statement: From after To is a 400', async () => {
    await expect(new BalanceService(dsFor([])).generateAccountStatement({ memberId: 1, fromDate: '2025-12-31', toDate: '2025-01-01' })).rejects.toThrow('From date');
  });
});

describe('DataConsistencyService (live tables)', () => {
  it('is HEALTHY only when every check finds nothing', async () => {
    const r = await new DataConsistencyService(dsFor([summaryRule(CLEAN_SUMMARY), MEMBER_LIST, [/count\(\*\) AS n/, [{ n: '0' }]], [/SUM\(CASE/, [{ dr: '10', cr: '10' }]]])).runConsistencyChecks();
    expect(r.overallStatus).toBe('HEALTHY');
    expect(r.passedChecks).toBe(9);
  });

  it('ES-773: a ledger row posted to a missing member is counted from the single grouped query', async () => {
    const ds = dsFor([
      summaryRule([{ mbno: '1', n: '5', dr: '50000', cr: '50000', net: '0', nonpos: '0' }, { mbno: '2', n: '2', dr: '20000', cr: '20000', net: '0', nonpos: '0' }]),
      MEMBER_LIST_9,
      [/count\(\*\) AS n/, [{ n: '0' }]],
      [/SUM\(CASE/, [{ dr: '10', cr: '10' }]],
    ]);
    const r = await new DataConsistencyService(ds).runConsistencyChecks();
    expect(r.checks.find(c => c.checkName.startsWith('Orphaned'))).toMatchObject({ status: 'WARNING', affectedRecords: 7 });
  });

  it('reports a real problem instead of PASS (a ledger row with a zero or negative amount)', async () => {
    const ds = dsFor([
      summaryRule([{ mbno: '1', n: '5', dr: '100000', cr: '100000', net: '0', nonpos: '3' }]),
      MEMBER_LIST,
      [/trans_amt <= 0/, [{ n: '3' }]],
      [/count\(\*\) AS n/, [{ n: '0' }]],
      [/SUM\(CASE/, [{ dr: '10', cr: '10' }]],
    ]);
    const r = await new DataConsistencyService(ds).runConsistencyChecks();
    expect(r.overallStatus).toBe('CRITICAL_ISSUES');
    expect(r.checks.find(c => c.checkName.startsWith('Numerical'))).toMatchObject({ status: 'FAIL', affectedRecords: 3 });
  });

  it('a ledger whose debits and credits differ is a warning with the difference', async () => {
    const ds = dsFor([[/SUM\(CASE/, [{ dr: '1000000', cr: '1605000' }]]]);
    const r = await new DataConsistencyService(ds).checkBalanceConsistency();
    expect(r.status).toBe('WARNING');
    expect(r.message).toContain('credits higher');
  });

  it('a check whose query fails is a FAIL, never a silent PASS', async () => {
    const ds = { query: jest.fn().mockRejectedValue(new Error('boom')) } as any;
    const r = await new DataConsistencyService(ds).checkDuplicateRecords();
    expect(r.status).toBe('FAIL');
  });
});

describe('DataCorrectionService (switched off)', () => {
  const svc = new DataCorrectionService();
  it.each([
    ['autoFixConsistencyIssues', () => svc.autoFixConsistencyIssues()],
    ['fixOrphanedRecords', () => svc.fixOrphanedRecords([])],
    ['correctBalanceDiscrepancies', () => svc.correctBalanceDiscrepancies([])],
    ['removeDuplicateRecords', () => svc.removeDuplicateRecords('member', 'oldest')],
    ['fixDataIntegrityIssues', () => svc.fixDataIntegrityIssues()],
    ['recalculateAllBalances', () => svc.recalculateAllBalances()],
  ])('%s refuses with a clear reason and changes nothing', async (_n, run) => {
    await expect((run as any)()).rejects.toThrow('switched off');
  });
});

describe('DataConsistencyService (concurrent callers)', () => {
  it('callers that ask at the same time share one run instead of starting their own', async () => {
    const ds = dsFor([[/count\(\*\) AS n/, [{ n: '0' }]], [/SUM\(CASE/, [{ dr: '10', cr: '10' }]]]);
    const svc = new DataConsistencyService(ds);
    const [a, b, c] = await Promise.all([svc.runConsistencyChecks(), svc.runConsistencyChecks(), svc.runConsistencyChecks()]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    const callsForOneRun = ds.query.mock.calls.length;
    // a later call (nobody running) starts a new run
    await svc.runConsistencyChecks();
    expect(ds.query.mock.calls.length).toBe(callsForOneRun * 2);
  });
});
