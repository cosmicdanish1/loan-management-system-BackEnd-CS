import { BadRequestException } from '@nestjs/common';
import { MemberBalanceTransferService, splitTransfer } from '../../../src/modules/transaction/services-v2/member-balance-transfer.service';

interface Fake {
  members?: string[];                                         // active members with a funds row
  heads?: Record<string, { pflag: string; headtype: string }>;
  ledger?: Record<string, Record<string, { dr: number; cr: number }>>; // head -> member -> sums
  balances?: Record<string, Record<string, number>>;          // member_balances: member -> column -> value
  working?: string;
  closed?: boolean;
  failOn?: RegExp;
  waiting?: boolean;                                          // a PENDING transfer voucher already exists for the debit head
}

const build = (o: Fake = {}) => {
  const members = o.members ?? ['1001'];
  const heads = o.heads ?? { L1003: { pflag: 'L', headtype: 'OTH' }, L1004: { pflag: 'L', headtype: 'CD' }, L1002: { pflag: 'L', headtype: 'MD' }, A1008: { pflag: 'A', headtype: 'BANK' } };
  const ledger = o.ledger ?? {};
  const balances = o.balances ?? {};
  const calls: Array<{ sql: string; params: any[] }> = [];
  const writes: Array<{ sql: string; params: any[] }> = [];

  const qr: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (o.failOn && o.failOn.test(sql)) throw new Error('db down');
      if (/INSERT INTO|UPDATE member_balances/.test(sql)) { writes.push({ sql, params }); return []; }
      if (/FROM headmaster WHERE code = ANY/.test(sql)) return (params[0] as string[]).filter(c => heads[c]).map(c => ({ code: c, ...heads[c] }));
      if (/FROM ledger/.test(sql) && /GROUP BY mbno/.test(sql)) {
        const [head, , only] = params as [string, string, string[] | undefined];
        return Object.entries(ledger[head] ?? {}).filter(([m]) => !only || only.includes(m)).map(([m, v]) => ({ mbno: m, dr: v.dr, cr: v.cr }));
      }
      if (/FROM member_master m/.test(sql)) return (params[0] as string[]).filter(m => members.includes(m)).map(m => ({ mbno: m, name: `Member ${m}` }));
      // ES-699: the closed-day check (SELECT 1 FROM getworkingdate ...) also contains the text of the working-date query, so answer it first
      if (/SELECT 1 FROM getworkingdate/.test(sql)) return o.closed ? [{ x: 1 }] : [];
      if (/FROM getworkingdate WHERE dayend_flag = 'N'/.test(sql)) return [{ d: o.working ?? '2026-08-25' }];
      if (/dayend_flag = 'Y'/.test(sql)) return o.closed ? [{ x: 1 }] : [];
      if (/to_regclass/.test(sql)) return [{ t: null }];
      if (/FROM member_balances/.test(sql)) {
        const col = /COALESCE\((\w+), 0\)/.exec(sql)![1]!;
        const v = balances[String(params[0])]?.[col];
        return v === undefined ? [] : [{ bal: v }];
      }
      if (/FROM vouchers\s+WHERE "sourceModule"/.test(sql)) return o.waiting ? [{ voucherNumber: 'J00099' }] : [];
      if (/AS next_id FROM vouchers/.test(sql)) return [{ next_id: '7' }];
      if (/AS next_no FROM transactions/.test(sql)) return [{ next_no: '41' }];
      if (/MAX\(ledgerid\)/.test(sql)) return [{ max_id: '0' }];
      if (/MAX\(trans_no\)/.test(sql)) return [{ max_no: '0' }];
      if (/j_vchr_no/.test(sql)) return [{ last: 'J00000' }];
      return [];
    }),
  };
  const dataSource: any = { query: qr.query, createQueryRunner: jest.fn().mockReturnValue(qr) };
  return { service: new MemberBalanceTransferService(dataSource), qr, calls, writes, balances };
};

const stagedRows = (w: Array<{ sql: string; params: any[] }>) =>
  w.filter(x => /INSERT INTO transactions/.test(x.sql)).map(x => ({ transNo: x.params[0], side: x.params[1], date: x.params[2], mbno: x.params[3], accType: x.params[4], amt: x.params[5], vch: x.params[6], code: x.params[7], user: x.params[9] }));
const voucherInsert = (w: Array<{ sql: string; params: any[] }>) => w.find(x => /INSERT INTO vouchers/.test(x.sql));

describe('splitTransfer (the legacy rule, without its zeroing bug)', () => {
  it.each([
    // debit-head balance, credit-head balance, limit -> to credit head, to excess head
    [1000, 0, 300, 300, 700],        // limit below the balance: only the limit moves
    [1000, 0, 5000, 1000, 0],        // all fits
    [15677, 36081, 20000, 0, 15677], // the credit head is already above the limit: everything goes to excess
    [1000, 200, 500, 300, 700],      // only what is left under the limit
    [1000, 200, 1200, 1000, 0],      // exactly fills the limit
    [1000, 0, 0, 0, 1000],           // limit 0: only the excess leg
    [100.456, 0, 50.1, 50.1, 50.36], // paise
  ])('db %p, cr %p, limit %p -> %p / %p', (db, cr, limit, wantCr, wantEx) => {
    expect(splitTransfer(db, cr, limit)).toEqual({ crAmt: wantCr, exCrAmt: wantEx });
  });
});

describe('MemberBalanceTransferService generate', () => {
  it('moves the debit-head balance up to what is left under the credit limit and the rest to excess', async () => {
    const { service } = build({ ledger: { L1003: { '1001': { dr: 0, cr: 1000 } }, L1004: { '1001': { dr: 0, cr: 200 } } } });
    const r = await service.generate('L1003', 'L1004', 500, 'L1002', '2026-08-25');
    expect(r.entries).toEqual([{ srNo: 1, mbno: '1001', name: 'Member 1001', dbHeadBal: 1000, crHeadBal: 200, dbAmt: 1000, crAmt: 300, exCrAmt: 700 }]);
    expect(r).toMatchObject({ totalDebit: 1000, totalCredit: 300, excCredit: 700 });
  });

  it('a member whose balance is zero or on the wrong side (negative) is left alone', async () => {
    const { service } = build({
      members: ['1', '2', '3'],
      ledger: { L1003: { '1': { dr: 0, cr: 500 }, '2': { dr: 997566, cr: 0 }, '3': { dr: 100, cr: 100 } } },
    });
    const r = await service.generate('L1003', 'L1004', 999999999, '', '2026-08-25');
    expect(r.entries.map(e => e.mbno)).toEqual(['1']);
  });

  it('a credit-normal head reads as cr - dr', async () => {
    const { service } = build({
      ledger: { L1003: { '1001': { dr: 40, cr: 100 } }, L1004: { '1001': { dr: 10, cr: 30 } } },
    });
    const r = await service.generate('L1003', 'L1004', 999999999, '', '2026-08-25');
    expect(r.entries[0]).toMatchObject({ dbHeadBal: 60, crHeadBal: 20 });
  });

  it('ES-871: a debit-normal head (bank, cash, loan) is refused, as a transfer needs credit-balance heads on both sides', async () => {
    const { service } = build();
    await expect(service.generate('A1008', 'L1004', 100, '', '2026-08-25')).rejects.toThrow(/cannot be used in a Member Balance Transfer/);
    await expect(service.generate('L1003', 'A1008', 100, '', '2026-08-25')).rejects.toThrow(/cannot be used in a Member Balance Transfer/);
  });

  it('inactive members, members without a funds row and member number 0 are not listed', async () => {
    const { service } = build({ members: ['1'], ledger: { L1003: { '1': { dr: 0, cr: 5 }, '2': { dr: 0, cr: 5 }, '0': { dr: 0, cr: 9 } } } });
    expect((await service.generate('L1003', 'L1004', 100, '', '2026-08-25')).entries.map(e => e.mbno)).toEqual(['1']);
  });

  it('ES-689: one grouped balance query per head, not two queries per member', async () => {
    const many: Record<string, { dr: number; cr: number }> = {};
    const ids: string[] = [];
    for (let i = 1; i <= 500; i++) { many[String(i)] = { dr: 0, cr: 10 }; ids.push(String(i)); }
    const { service, calls } = build({ members: ids, ledger: { L1003: many } });
    const r = await service.generate('L1003', 'L1004', 100, '', '2026-08-25');
    expect(r.entries).toHaveLength(500);
    expect(calls.filter(c => /FROM ledger/.test(c.sql))).toHaveLength(2); // debit head + credit head
    expect(calls.length).toBeLessThan(10);
  });

  it('refuses the same head twice, an unknown head, or the excess head equal to another head', async () => {
    const { service } = build();
    await expect(service.generate('L1003', 'L1003', 100, '', '2026-08-25')).rejects.toThrow(/three different heads/);
    await expect(service.generate('L1003', 'L1004', 100, 'L1004', '2026-08-25')).rejects.toThrow(/three different heads/);
    await expect(service.generate('ZZZZ', 'L1004', 100, '', '2026-08-25')).rejects.toThrow(/Head ZZZZ does not exist/);
    await expect(service.generate('', 'L1004', 100, '', '2026-08-25')).rejects.toThrow(BadRequestException);
  });
});

// ES-695: the transfer is saved as a PENDING journal voucher; Pass Transactions posts it (and can reverse it or reject it).
describe('MemberBalanceTransferService post (stages a pending journal voucher)', () => {
  const posting = { ledger: { L1003: { '1001': { dr: 0, cr: 1000 } }, L1004: { '1001': { dr: 0, cr: 200 } } }, balances: { '1001': { compulsory_deposit: 5000 } } };
  const entries: any = [{ mbno: '1001', dbAmt: 99999, crAmt: 99999, exCrAmt: 0 }];

  it('saves one PENDING JOURNAL voucher dated with the working date, marked with the transfer source module', async () => {
    const { service, writes } = build({ ...posting, working: '2026-08-25' });
    const r = await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(r).toMatchObject({ success: true, voucherNo: 'J00001', voucherDate: '2026-08-25', members: 1, totalDebit: 1000 });
    const v = voucherInsert(writes)!;
    expect(v.sql).toContain("'JOURNAL'"); expect(v.sql).toContain("'PENDING'");
    expect(v.params[1]).toBe('J00001'); expect(v.params[2]).toBe('2026-08-25'); expect(v.params[3]).toBe(1000);
    expect(v.params[5]).toContain('MBT_DEBIT:L1003|'); expect(v.params[6]).toBe('MEMBER_BALANCE_TRANSFER');
  });

  it('moves nothing: no ledger row, no Cash Book line and no member balance change until it is passed', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(writes.filter(x => /INSERT INTO ledger|INSERT INTO tblcashbook|UPDATE member_balances/.test(x.sql))).toHaveLength(0);
  });

  it('staged lines are pending (pass_flag N), dated on the working date, and carry the voucher number and the user', async () => {
    const { service, writes } = build({ ...posting, working: '2026-08-25' });
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    const insert = writes.find(x => /INSERT INTO transactions/.test(x.sql))!;
    expect(insert.sql).toContain("'N', 'N'");
    for (const x of stagedRows(writes)) { expect(x.date).toBe('2026-08-25'); expect(x.vch).toBe('J00001'); expect(x.user).toBe('clerk1'); }
    expect(stagedRows(writes).map(x => x.transNo)).toEqual([41, 42, 43]);
  });

  it('amounts come from the ledger, not from the client (ES-421 / recompute)', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(stagedRows(writes).map(x => [x.side, x.code, x.amt])).toEqual([['DR', 'L1003', 1000], ['CR', 'L1004', 300], ['CR', 'L1002', 700]]);
  });

  it('the staged voucher balances: debits = credits + excess', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    const l = stagedRows(writes);
    expect(l.filter(x => x.side === 'DR').reduce((s, x) => s + x.amt, 0)).toBe(l.filter(x => x.side === 'CR').reduce((s, x) => s + x.amt, 0));
  });

  it('ES-692: staged lines carry the head type, so Pass moves the member RD/CD balance with the right account type', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(stagedRows(writes).map(x => x.accType)).toEqual(['OTH', 'CD', 'MD']);
  });

  it('refuses when part of a balance is above the credit limit and no excess head is chosen (ES-421), writing nothing', async () => {
    const { service, writes, qr } = build(posting);
    await expect(service.post(entries, 'L1003', 'L1004', '', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/Choose an excess head/);
    expect(writes).toHaveLength(0);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
  });

  it('refuses a Balance As On after the posting date', async () => {
    const { service, writes } = build({ ...posting, working: '2026-08-25' });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-09-01')).rejects.toThrow(/cannot be after the posting date/);
    expect(writes).toHaveLength(0);
  });

  it('a closed day refuses the transfer', async () => {
    const { service, writes } = build({ ...posting, closed: true });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/already closed/);
    expect(writes).toHaveLength(0);
  });

  it('members that no longer have a balance to move make the save refuse, not save nothing silently', async () => {
    const { service } = build({ ledger: { L1003: { '1001': { dr: 0, cr: 0 } } } });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/Generate the list again/);
  });

  it('the same member listed twice is moved once', async () => {
    const { service, writes } = build(posting);
    await service.post([...entries, ...entries], 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(stagedRows(writes).filter(x => x.side === 'DR')).toHaveLength(1);
  });

  it('refuses a second transfer for the same Debit Head while the first one is still waiting in Pass Transactions', async () => {
    const { service, writes, qr } = build({ ...posting, waiting: true });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/J00099.*still waiting in Pass Transactions/);
    expect(writes).toHaveLength(0);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
  });

  it('the ledger lock is taken before the balances are read', async () => {
    const { service, calls } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    const lock = calls.findIndex(c => /pg_advisory_xact_lock/.test(c.sql));
    const read = calls.findIndex(c => /FROM ledger/.test(c.sql) && /GROUP BY mbno/.test(c.sql));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(read);
  });

  it('rolls back and wraps a database failure', async () => {
    const { service, qr } = build({ ...posting, failOn: /INSERT INTO transactions/ });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/Failed to save member balance transfer: db down/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.release).toHaveBeenCalled();
  });
});
