import { BadRequestException, NotFoundException } from '@nestjs/common';
import { InterestService } from '../../../src/modules/interest/interest.service';

// ES-866: (1) a run for ONE member no longer locks the period for the others, (2) a wrong run can be reversed.
const sbBefore = process.env.SB_ENABLED;
beforeAll(() => { process.env.SB_ENABLED = 'true'; });
afterAll(() => { if (sbBefore === undefined) delete process.env.SB_ENABLED; else process.env.SB_ENABLED = sbBefore; });

interface Opt { overlapRows?: any[]; run?: any[]; paid?: any[]; legs?: any[]; later?: any[]; sb?: Record<string, number>; byVoucher?: any[] }
function mk(o: Opt = {}) {
  const calls: Array<[string, any[] | undefined]> = [];
  const manager: any = {
    query: jest.fn(async (sql: string, p?: any[]) => {
      calls.push([sql, p]);
      if (/SELECT im\.id,/.test(sql)) return o.overlapRows ?? [];
      if (/FROM interestpaid WHERE vchrno/.test(sql)) return o.byVoucher ?? [];
      if (/FROM interestmaster WHERE id = \$1/.test(sql)) return o.run ?? [];
      if (/SELECT mbno, interest, vchrno/.test(sql)) return o.paid ?? [];
      if (/JOIN interestpaid ip ON ip\.id = im\.id/.test(sql)) return o.later ?? [];
      if (/FROM ledger\s+WHERE receipt_vchr_no = ANY/.test(sql)) return o.legs ?? [];
      if (/SELECT balance FROM sbmaster/.test(sql)) { const b = (o.sb ?? {})[String(p![0])]; return b === undefined ? [] : [{ balance: b }]; }
      if (/MAX\(trans_no\)/.test(sql)) return [{ next_no: 500, next_ledger_id: 900 }];
      if (/MAX\(id\), 0\) \+ 1 AS n FROM vouchers/.test(sql)) return [{ n: 77 }];
      return [];
    }),
  };
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), manager };
  const ds: any = { manager, createQueryRunner: jest.fn(() => qr), query: jest.fn().mockResolvedValue([]) };
  const svc: any = new InterestService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, ds);
  jest.spyOn(svc.logger, 'log').mockImplementation(() => undefined);
  return { svc: svc as InterestService, anySvc: svc, qr, manager, calls };
}
const from = new Date('2026-08-01'); const to = new Date('2026-12-31');

describe('ES-866 per-member overlap check', () => {
  it('a run for all members is stopped by any overlapping run', async () => {
    const t = mk({ overlapRows: [{ id: 10, has_rows: true, paid_member: false }] });
    expect(await t.anySvc.findOverlappingRun(t.manager, 'MD', from, to, undefined)).toMatchObject({ id: 10, reason: 'all' });
  });
  it('a run for ONE member is NOT stopped by an overlapping run that paid other members only', async () => {
    const t = mk({ overlapRows: [{ id: 10, has_rows: true, paid_member: false }] });
    expect(await t.anySvc.findOverlappingRun(t.manager, 'MD', from, to, '990042407')).toBeNull();
  });
  it('a run for ONE member is stopped by an overlapping run that paid that member', async () => {
    const t = mk({ overlapRows: [{ id: 10, has_rows: true, paid_member: true }] });
    expect(await t.anySvc.findOverlappingRun(t.manager, 'MD', from, to, '990042454')).toMatchObject({ id: 10, reason: 'member' });
  });
  it('an old run with no payment rows cannot say whom it paid, so it stops everybody (as before)', async () => {
    const t = mk({ overlapRows: [{ id: 3, has_rows: false, paid_member: false }] });
    expect(await t.anySvc.findOverlappingRun(t.manager, 'MD', from, to, '990042454')).toMatchObject({ id: 3, reason: 'unknown' });
  });
  it('no overlapping run means no block, and the member number is a bound parameter', async () => {
    const t = mk();
    expect(await t.anySvc.findOverlappingRun(t.manager, 'MD', from, to, '77')).toBeNull();
    const call = t.calls.find((c) => /SELECT im\.id,/.test(c[0]))!;
    expect(call[1]).toEqual(['MD', to, from, '77']);
    expect(call[0]).not.toMatch(/'77'/);
  });
});

describe('ES-866 reverseInterestRun', () => {
  const run = [{ id: 10, inttype: 'SB', frdt: '2026-08-01', todt: '2026-12-31', rate: 4 }];
  const paid = [{ mbno: '1', interest: '50.00', vchrno: 'J00009', account_number: 1 }, { mbno: '2', interest: '25.50', vchrno: 'J00009', account_number: 2 }];
  const legs = [
    { trans_type: 'CR', code: 'A001', mbno: '1', acc_no: 1, acc_type: 'SB', trans_amt: '50.00', receipt_vchr_no: 'J00009', narration: 'x' },
    { trans_type: 'DR', code: 'E1033', mbno: 0, acc_no: 0, acc_type: 'OTH', trans_amt: '50.00', receipt_vchr_no: 'J00009', narration: 'x' },
    { trans_type: 'CR', code: 'A001', mbno: '2', acc_no: 2, acc_type: 'SB', trans_amt: '25.50', receipt_vchr_no: 'J00009', narration: 'x' },
    { trans_type: 'DR', code: 'E1033', mbno: 0, acc_no: 0, acc_type: 'OTH', trans_amt: '25.50', receipt_vchr_no: 'J00009', narration: 'x' },
  ];
  const good = (extra: Opt = {}) => mk({ run, paid, legs, sb: { '1': 1000, '2': 500 }, ...extra });
  const sqlOf = (t: any, re: RegExp) => t.calls.filter((c: any) => re.test(c[0]));

  it('needs a reason and an id or voucher number, and touches nothing without them', async () => {
    const t = good();
    await expect(t.svc.reverseInterestRun({ interestId: 10, reason: ' x ' })).rejects.toThrow(/reason/);
    await expect(t.svc.reverseInterestRun({ reason: 'wrong account type' })).rejects.toThrow(/run id or its voucher number/);
    expect(t.qr.startTransaction).not.toHaveBeenCalled();
  });
  it('posts every leg the other way round under a new voucher, takes the SB interest back, removes the run and writes the audit row', async () => {
    const t = good();
    const r = await t.svc.reverseInterestRun({ interestId: 10, reason: 'run for the wrong account type' }, 'akshay');
    expect(r).toMatchObject({ reversedRunId: 10, originalVoucher: 'J00009', members: 2, totalInterest: 75.5 });
    expect(r.reversalVoucher).toMatch(/^J\d{5}$/);
    const ins = sqlOf(t, /INSERT INTO ledger/);
    expect(ins).toHaveLength(4);
    expect(ins.map((c: any) => c[1][2])).toEqual(['DR', 'CR', 'DR', 'CR']); // each original leg flipped
    expect(ins.map((c: any) => c[1][7])).toEqual(['50.00', '50.00', '25.50', '25.50']); // same amounts
    expect(new Set(ins.map((c: any) => c[1][8]))).toEqual(new Set([r.reversalVoucher]));
    expect(ins[0][1][9]).toMatch(/^REVERSAL of J00009: run for the wrong account type/);
    const sb = sqlOf(t, /UPDATE sbmaster/);
    expect(sb.map((c: any) => [c[1][0], c[1][1]])).toEqual([[50, '1'], [25.5, '2']]);
    expect(sqlOf(t, /INSERT INTO voucher_reversal_audit/)).toHaveLength(1);
    expect(sqlOf(t, /INSERT INTO voucher_reversal_audit/)[0][1][3]).toBe('akshay');
    expect(sqlOf(t, /DELETE FROM interestpaid/)).toHaveLength(1);
    expect(sqlOf(t, /DELETE FROM interestmaster/)).toHaveLength(1);
    expect(sqlOf(t, /UPDATE vouchers SET status = 'REVERSED'/)).toHaveLength(1);
    expect(sqlOf(t, /INSERT INTO vouchers/)).toHaveLength(1);
    expect(t.qr.commitTransaction).toHaveBeenCalledTimes(1);
  });
  it('finds the run from its voucher number', async () => {
    const t = good({ byVoucher: [{ id: 10 }] });
    expect((await t.svc.reverseInterestRun({ voucherNumber: 'J00009', reason: 'wrong period used' })).reversedRunId).toBe(10);
  });
  it('an unknown run is a 404 and nothing is written', async () => {
    const t = mk({ run: [] });
    await expect(t.svc.reverseInterestRun({ interestId: 99, reason: 'wrong period used' })).rejects.toBeInstanceOf(NotFoundException);
    expect(t.qr.rollbackTransaction).toHaveBeenCalled(); expect(t.qr.commitTransaction).not.toHaveBeenCalled();
  });
  it('an FD run is refused', async () => {
    const t = mk({ run: [{ ...run[0], inttype: 'FD' }], paid, legs });
    await expect(t.svc.reverseInterestRun({ interestId: 10, reason: 'wrong period used' })).rejects.toThrow(/Fixed Deposit/);
  });
  it('is refused while a later run has paid the same members', async () => {
    const t = good({ later: [{ id: 11 }] });
    await expect(t.svc.reverseInterestRun({ interestId: 10, reason: 'wrong period used' })).rejects.toThrow(/later interest run \(11\)/);
    expect(sqlOf(t, /INSERT INTO ledger/)).toHaveLength(0);
  });
  it('is refused, with nothing changed, when a member no longer has the interest in the saving balance', async () => {
    const t = good({ sb: { '1': 1000, '2': 10 } });
    const err: any = await t.svc.reverseInterestRun({ interestId: 10, reason: 'wrong period used' }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(String(err.message)).toMatch(/member\(s\) 2/);
    expect(sqlOf(t, /UPDATE sbmaster/)).toHaveLength(0);
    expect(t.qr.commitTransaction).not.toHaveBeenCalled();
  });
  it('is refused when the run has no ledger legs', async () => {
    await expect(good({ legs: [] }).svc.reverseInterestRun({ interestId: 10, reason: 'wrong period used' })).rejects.toThrow(/ledger legs/);
  });
  it('takes the same advisory lock as a run of that type', async () => {
    const t = good();
    await t.svc.reverseInterestRun({ interestId: 10, reason: 'wrong period used' });
    expect(t.calls.some((c) => /pg_advisory_xact_lock/.test(c[0]) && c[1]?.[0] === 'interest_run:SB')).toBe(true);
  });
});
