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
      if (/MAX\(ledgerid\)/.test(sql)) return [{ max_id: '0' }];
      if (/MAX\(trans_no\)/.test(sql)) return [{ max_no: '0' }];
      if (/j_vchr_no/.test(sql)) return [{ last: 'J00000' }];
      return [];
    }),
  };
  const dataSource: any = { query: qr.query, createQueryRunner: jest.fn().mockReturnValue(qr) };
  return { service: new MemberBalanceTransferService(dataSource), qr, calls, writes, balances };
};

const ledgerRows = (w: Array<{ sql: string; params: any[] }>) =>
  w.filter(x => /INSERT INTO ledger/.test(x.sql)).map(x => ({ date: x.params[1], side: x.params[2], code: x.params[3], mbno: x.params[4], accType: x.params[5], amt: x.params[6], vch: x.params[7], user: x.params[9] }));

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

  it('a debit-normal head reads as dr - cr and a credit-normal head as cr - dr', async () => {
    const { service } = build({
      ledger: { A1008: { '1001': { dr: 100, cr: 40 } }, L1004: { '1001': { dr: 10, cr: 30 } } },
    });
    const r = await service.generate('A1008', 'L1004', 999999999, '', '2026-08-25');
    expect(r.entries[0]).toMatchObject({ dbHeadBal: 60, crHeadBal: 20 });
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

describe('MemberBalanceTransferService post', () => {
  const posting = { ledger: { L1003: { '1001': { dr: 0, cr: 1000 } }, L1004: { '1001': { dr: 0, cr: 200 } } }, balances: { '1001': { compulsory_deposit: 5000 } } };
  const entries: any = [{ mbno: '1001', dbAmt: 99999, crAmt: 99999, exCrAmt: 0 }];

  it('ES-691: every row is dated with the Day-End working date, and carries the voucher number and the user', async () => {
    const { service, writes } = build({ ...posting, working: '2026-08-25' });
    const r = await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(r).toMatchObject({ success: true, voucherNo: 'J00001' });
    const rows = ledgerRows(writes);
    expect(rows.length).toBe(3);
    for (const x of rows) {
      expect(x.date.getFullYear() + '-' + String(x.date.getMonth() + 1).padStart(2, '0') + '-' + String(x.date.getDate()).padStart(2, '0')).toBe('2026-08-25');
      expect(x.vch).toBe('J00001'); expect(x.user).toBe('clerk1');
    }
  });

  it('amounts come from the ledger, not from the client (ES-421 / recompute)', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(ledgerRows(writes).map(x => [x.side, x.code, x.amt])).toEqual([['DR', 'L1003', 1000], ['CR', 'L1004', 300], ['CR', 'L1002', 700]]);
  });

  it('the voucher balances: debits = credits + excess, in the ledger and in the Cash Book', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    const l = ledgerRows(writes);
    expect(l.filter(x => x.side === 'DR').reduce((s, x) => s + x.amt, 0)).toBe(l.filter(x => x.side === 'CR').reduce((s, x) => s + x.amt, 0));
    const cb = writes.filter(x => /INSERT INTO tblcashbook/.test(x.sql));
    expect(cb).toHaveLength(3);
    const rt = cb.reduce((s, x) => s + x.params[2], 0), pt = cb.reduce((s, x) => s + x.params[3], 0);
    expect(pt).toBe(1000); expect(rt).toBe(1000);
    for (const x of cb) { expect(x.params[5]).toBe('J00001'); expect(x.params[6]).toBe('clerk1'); }
  });

  it('ES-692: ledger rows carry the head type, and an RD/CD credit raises the member RD/CD balance', async () => {
    const { service, writes } = build(posting);
    await service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(ledgerRows(writes).map(x => x.accType)).toEqual(['OTH', 'CD', 'MD']);
    const up = writes.filter(x => /UPDATE member_balances/.test(x.sql));
    expect(up).toHaveLength(1);
    expect(up[0]!.sql).toContain('compulsory_deposit');
    expect(up[0]!.params).toEqual([5300, '1001']);
  });

  it('a debit from the RD/CD head lowers the member RD/CD balance', async () => {
    const { service, writes } = build({ ledger: { L1004: { '1001': { dr: 0, cr: 1000 } } }, balances: { '1001': { compulsory_deposit: 5000 } } });
    await service.post(entries, 'L1004', 'L1003', '', 'clerk1', 999999999, '2026-08-25');
    expect(writes.find(x => /UPDATE member_balances/.test(x.sql))!.params).toEqual([4000, '1001']);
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

  it('members that no longer have a balance to move make the post refuse, not post nothing silently', async () => {
    const { service } = build({ ledger: { L1003: { '1001': { dr: 0, cr: 0 } } } });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/Generate the list again/);
  });

  it('the same member listed twice is moved once', async () => {
    const { service, writes } = build(posting);
    await service.post([...entries, ...entries], 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25');
    expect(ledgerRows(writes).filter(x => x.side === 'DR')).toHaveLength(1);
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
    const { service, qr } = build({ ...posting, failOn: /INSERT INTO ledger/ });
    await expect(service.post(entries, 'L1003', 'L1004', 'L1002', 'clerk1', 500, '2026-08-25')).rejects.toThrow(/Failed to post member balance transfer: db down/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.release).toHaveBeenCalled();
  });
});
