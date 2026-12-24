import { isFromOffice } from '../../../src/modules/staff-app/office-network';
import { StaffMemberController } from '../../../src/modules/staff-app/staff-member.controller';
import { slotOf, StaffMemberService } from '../../../src/modules/staff-app/staff-member.service';
import { StaffViewHistoryService } from '../../../src/modules/staff-app/staff-view-history.service';
import { createStaffPortGate } from '../../../src/modules/staff-app/staff-port.gate';

jest.mock('../../../src/modules/shared/utils/posting-date', () => ({
  resolvePostingDate: async () => ({ date: '2026-12-24' }),
  postingDateAsDate: (d: string) => new Date(`${d}T00:00:00`),
}));

const PRIVATE = { phoneno: '9811111111', email: 'x@example.test', aadhaar: '123412341234', panno: 'ABCDE1234F', dob: '1980-01-01', address: 'Secret Street', salary: 55555, nominee_name: 'Secret Nominee', signature_image_path: 'sig.png' };
const quote = { loanAmt: 300000, noOfInstal: 80, instalAmt: 5177, effectiveSchedule: { monthlyPrincipal: 3750 }, outstandingPrincipal: 225000, futureInstallmentCount: 58, nrInterest: 3000, penalInterest: 120, finalClosureAmount: 236000,
  unpaidInstallments: [{ dueDate: '2026-10-20', principalDue: 3750 }, { dueDate: '2026-11-20', principalDue: 2250 }], repaymentHistory: [PRIVATE] };
const row = (over = {}) => ({ loancaseno: '501', loantype: 'RLN', loan_amt: 300000, balance: 225000, rate: 11, ledgerShowsRepaid: false, ...PRIVATE, ...over });

function build(o: { loans?: any[]; quote?: jest.Mock; known?: number; rd?: jest.Mock; liens?: any[] } = {}) {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('FROM member_master')) return [{ no: '1001', f_name: 'Sunita ', m_name: null, l_name: 'Example', joined: '2015-06-01', ...PRIVATE }];
    if (sql.includes('rd_lien')) return o.liens ?? [];
    return [{ n: o.known ?? 1 }];
  });
  const closure = o.quote ?? jest.fn(async () => quote);
  const svc = new StaffMemberService(
    { query } as any,
    { getMemberLoansFromMaster: async () => o.loans ?? [row()], getMemberBalancesSummary: async () => ({ shareBalance: 15000, ...PRIVATE }) } as any,
    { calculateEarlyClosure: closure } as any,
    { getTotalCurrentHoldings: o.rd ?? (async () => 42000), getLockedAmount: async () => 5000 } as any,
  );
  jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  return { svc, query, closure };
}

describe('member data for the phones (ES-1251)', () => {
  it('gives exactly the agreed fields', async () => {
    expect(await build().svc.member('1001')).toEqual({
      memberNo: '1001', name: 'Sunita Example', joinedOn: '2015-06-01', asOf: '2026-12-24',
      loans: [{ type: 'RLN', caseNo: '501', amount: 300000, monthlyPrincipal: 3750, principalOwed: 225000, rate: 11, slot: 1, unpaidMonths: [{ month: '2026-10', paid: 0 }, { month: '2026-11', paid: 1500 }],
        monthlyInterest: 1427, monthsLeft: 58, closingAmount: 236000, interestDue: 3000, penaltyDue: 120, rdHeld: 0 }],
      rd: { balance: 42000, locked: 5000 }, shares: { balance: 15000, monthEnd: 'NOT_AVAILABLE' },
    });
  });
  it('no private field gets out, not even when the services behind it return them', async () => {
    const text = JSON.stringify(await build().svc.member('1001'));
    for (const [field, value] of Object.entries(PRIVATE)) {
      expect(text).not.toContain(field);
      expect(text).not.toContain(String(value));
    }
  });
  it('always asks for one loan by member, case number and type', async () => {
    const { svc, closure } = build();
    await svc.member('1001');
    expect(closure).toHaveBeenCalledWith('501', new Date('2026-12-24T00:00:00'), 0, false, '1001', false, false, 'RLN');
  });
  it('a loan the desktop refuses is sent without figures, and the others are still there', async () => {
    const q = jest.fn(async (caseNo: string) => { if (caseNo === '501') throw new Error('refused'); return quote; });
    const [bad, good] = (await build({ loans: [row(), row({ loancaseno: '502' })], quote: q as any }).svc.member('1001')).loans;
    expect(bad).toMatchObject({ caseNo: '501', principalOwed: null, closingAmount: null, slot: null });
    expect(bad).not.toHaveProperty('unpaidMonths');
    expect(good).toMatchObject({ caseNo: '502', principalOwed: 225000 });
  });
  it('a loan the ledger shows as repaid has no principal owed', async () => {
    const [loan] = (await build({ loans: [row({ ledgerShowsRepaid: true })] }).svc.member('1001')).loans;
    expect(loan).toMatchObject({ principalOwed: null, closingAmount: null, note: expect.stringContaining('repaid') });
  });
  it('closed loans are left out, and unknown types are null', async () => {
    const { loans } = await build({ loans: [row({ balance: 0 }), row({ loancaseno: '7', loantype: 'ZZZ' })] }).svc.member('1001');
    expect(loans).toHaveLength(1);
    expect(loans[0].type).toBeNull();
  });
  it('a database fault is never "no loans"', async () => {
    await expect(build({ loans: [], known: 2 }).svc.member('1001')).rejects.toMatchObject({ status: 503 });
    expect((await build({ loans: [], known: 0 }).svc.member('1001')).loans).toEqual([]);
  });
  it('an RD balance that cannot be read is null, not zero', async () => {
    const { rd } = await build({ rd: jest.fn().mockRejectedValue(new Error('down')) }).svc.member('1001');
    expect(rd.balance).toBeNull();
  });
  it('RD held is the part of this loan only', async () => {
    const { loans } = await build({ loans: [row(), row({ loancaseno: '502' })], liens: [{ caseNo: '502', held: 3000 }] }).svc.member('1001');
    expect(loans.map((l) => l.rdHeld)).toEqual([0, 3000]);
  });

  it('slot: by the interest that is really charged, null when it fits neither', () => {
    const monthly = (slot: number) => Math.round(((11 / 1200) * 3750 * ((80 * 81) / 2) + slot * 300000 * (11 / 1200)) / 80);
    expect(slotOf(300000, 3750, monthly(1), 11, 80)).toBe(1);
    expect(slotOf(300000, 3750, monthly(2), 11, 80)).toBe(2);
    expect(slotOf(300000, 3750, monthly(0), 11, 80)).toBeNull();
    expect(slotOf(300000, 3750, 0, 11, 80)).toBeNull();
  });

  it('search: at least 2 characters, at most 8 results, wildcards are searched as themselves', async () => {
    const { svc, query } = build();
    for (const q of [undefined, '', ' a ', ['ab', 'cd']]) await expect(svc.search(q)).rejects.toMatchObject({ status: 400 });
    expect(await svc.search('10')).toEqual([{ memberNo: '1001', name: 'Sunita Example' }]);
    await svc.search('su%  ex');
    const calls = query.mock.calls as any[];
    expect(calls[0][1]).toEqual(['10%']);
    expect(calls[1][1]).toEqual(['%su\\%%', '%ex%']);
    for (const [sql] of calls) expect(sql).toContain('LIMIT 8');
  });
  it('a member number is a number', async () => {
    for (const no of ['abc', "1' OR 1=1", '', '1.5']) await expect(build().svc.member(no)).rejects.toMatchObject({ status: 400 });
  });
});

describe('who viewed which member (ES-1252)', () => {
  const phone = { id: 3, userId: 7, username: 'bob', name: 'Counter' };
  const make = (query: jest.Mock) => { const s = new StaffViewHistoryService({ query } as any); jest.spyOn((s as any).logger, 'error').mockImplementation(() => undefined); return s; };

  it('saves user, phone and member number, and nothing of the figures', async () => {
    const query = jest.fn(async () => []);
    const members: any = { member: jest.fn(async () => ({ memberNo: '1001', loans: [quote] })) };
    await new StaffMemberController(members, {} as any, make(query)).member('1001', { staffPhone: phone });
    expect(query).toHaveBeenCalledTimes(1);
    expect((query.mock.calls as any)[0][1]).toEqual([7, 'bob', 3, 'Counter', '1001']);
  });
  it('a view that cannot be saved is not shown', async () => {
    const members: any = { member: async () => ({ memberNo: '1001' }) };
    const ctrl = new StaffMemberController(members, {} as any, make(jest.fn().mockRejectedValue(new Error('down'))));
    await expect(ctrl.member('1001', { staffPhone: phone })).rejects.toMatchObject({ status: 503 });
  });
  it('filters by user, member and whole days', async () => {
    const query = jest.fn(async () => [{ total: 0 }]);
    await make(query).list({ userId: 7, memberNo: '1001', from: '2026-12-01', to: '2026-12-31', page: 2, limit: 20 });
    const [sql, values] = (query.mock.calls as any)[0];
    expect(values).toEqual([7, '1001', new Date(2026, 11, 1), new Date(2027, 0, 1)]);
    expect(sql).toMatch(/LIMIT 20 OFFSET 20/);
  });
});

describe('office network only (ES-1252)', () => {
  const from = (remoteAddress: string | undefined, headers = {}) => isFromOffice({ socket: { remoteAddress }, headers });
  it.each(['192.168.1.20', '::ffff:192.168.1.20', '10.0.0.4', '172.31.0.9', '127.0.0.1', '::1', 'fe80::1%12', 'fd12::5'])('%s is the office', (a) => expect(from(a)).toBe(true));
  it.each(['8.8.8.8', '::ffff:8.8.8.8', '172.32.0.1', '100.64.0.1', '2001:db8::1', '', undefined, 'x'])('%s is not', (a) => expect(from(a as any)).toBe(false));
  it.each(['cf-connecting-ip', 'x-forwarded-for', 'forwarded', 'via'])('a request passed on by a tunnel is not, whatever %s says', (h) => {
    expect(from('127.0.0.1', { [h]: '192.168.1.20' })).toBe(false);
  });
  it('the phone connection refuses it before anything else; the desktop is not affected', () => {
    const run = (encrypted: boolean) => { const next = jest.fn(); createStaffPortGate('api/v1')({ path: '/api/v1/auth/login', method: 'POST', headers: { 'cf-ray': 'x' }, socket: { encrypted, remoteAddress: '127.0.0.1' } }, {}, next); return next.mock.calls[0][0]; };
    expect(run(true).getResponse().code).toBe('OFFICE_ONLY');
    expect(run(false)).toBeUndefined();
  });
});
