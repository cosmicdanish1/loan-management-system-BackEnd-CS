import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MemberInsuranceService } from '../../../src/modules/mobile/data/member-insurance.service';
import { MemberLoanPagesService } from '../../../src/modules/mobile/data/member-loan-pages.service';
import { borrowYes, forMemberCopy, largestLoan, memberCopyLayout, toPremium } from '../../../src/modules/mobile/data/member-more.mapper';
import { buildAgreementLayout } from '../../../src/modules/loan/services-v2/reagreement/reagreement-agreement.layout';

const ME = { mbno: '900000001', deviceId: 7 };
const flags = (on = true) => ({ assertOn: jest.fn(async () => { if (!on) throw new NotFoundException({ code: 'FEATURE_DISABLED' }); }) });
const codeOf = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.getResponse?.().code ?? e.message);

const rules = (o: any = {}) => ({
  ruleApplies: true, loanAmount: 0, existingOutstanding: 0, sanctionedNotPaid: 0, maxLimit: 100000, rdPct: 5, currentRd: 0, rdShortfall: 0,
  sharePct: 5, currentShare: 0, shareShortfall: 0, shortfallMode: 'DEDUCT', netDisbursement: 0, isEligible: true, ...o,
}) as any;

const AGREEMENT: any = {
  status: 'FINAL', reagreementNo: 'RA-1', issueNo: 1, issuedAt: '2026-08-26T10:00:00Z', applicationDate: '2026-08-26', effectiveDate: '2026-08-26', firstDueMonth: '2026-10-01',
  voucherNo: 'VCH777', reason: 'PRIVATE STAFF WORDS', member: { mbno: '900000001', name: 'OWN NAME', office: 'O1' },
  sureties: [{ mbno: '911111111', name: 'FIRST SURETY PERSON' }, { mbno: '922222222', name: 'SECOND SURETY PERSON' }],
  loanType: 'RLN', loanTypeName: 'Regular Loan', oldCaseNo: '1', newCaseNo: '2',
  old: { rate: 12, installments: 60, monthlyPrincipal: 1, monthlyInterest: 1, monthlyInstallment: 2, paidInstallments: 3 },
  neu: { rate: 12, installments: 48, monthlyPrincipal: 1, monthlyInterest: 1, monthlyInstallment: 2, slot: 1, delayMonths: 1, delayInterest: 0, totalRbInterest: 0, totalInterestForEmi: 0 },
  outstandingPrincipal: 100, nrInterest: 0, penaltyCollected: 0, carriedInterest: 0, collectedNow: 0, oldRemainingPayable: 100, newTotalPayable: 90,
};

describe('largestLoan', () => {
  it.each([
    ['limit less what is owed and what is sanctioned', { existingOutstanding: 30000, sanctionedNotPaid: 20000 }, 50000],
    ['never below zero', { existingOutstanding: 130000 }, 0],
    ['whole rupees', { existingOutstanding: 0.5 }, 99999],
    ['BLOCK: the deposit and the shares limit it', { shortfallMode: 'BLOCK', currentRd: 2000, currentShare: 1000, existingOutstanding: 5000 }, 15000],
    ['against RD: the desktop figure itself', { rdBacked: true, maxLoanAmount: 4321 }, 4321],
    ['rule switched off: no figure', { ruleApplies: false }, null],
  ])('%s', (_n, o, want) => expect(largestLoan(rules(o))).toBe(want));
});

it('borrowYes shows what is kept back, and nothing is kept when the rule says IGNORE', () => {
  const s = rules({ loanAmount: 1000, rdShortfall: 50, shareShortfall: 20, netDisbursement: 930 });
  expect(borrowYes('ALN', s)).toEqual({ loanType: 'ALN', loanTypeName: 'Emergency loan', status: 'POSSIBLE', reason: null, amount: '1000.00', alreadyUsed: '0.00', keptForRd: '50.00', keptForShares: '20.00', youReceive: '930.00' });
  expect(borrowYes('ALN', { ...s, shortfallMode: 'IGNORE' })).toMatchObject({ keptForRd: '0.00', keptForShares: '0.00' });
});

describe('toPremium', () => {
  const row = { day: '2026-03-31', amount: '375', fy_start: '2025-04-01', fy_end: '2026-03-31', months: 9 };
  it('a member who joined in July paid for July to March', () => expect(toPremium(row)).toEqual({ paidOn: '2026-03-31', amount: '375.00', from: '2025-07-01', until: '2026-03-31' }));
  it('whole year', () => expect(toPremium({ ...row, months: 12 })).toMatchObject({ from: '2025-04-01' }));
  it('no period is invented for an entry without a desktop run', () => expect(toPremium({ ...row, fy_start: null, fy_end: null, months: null })).toMatchObject({ from: null, until: null }));
});

describe('member copy of a new agreement', () => {
  const text = memberCopyLayout(buildAgreementLayout(forMemberCopy(AGREEMENT)));
  const all = text.lines.join('\n');
  it('has the terms, and nothing of the sureties, the staff or a signature', () => {
    expect(all).toMatch(/MEMBER COPY - NOT SIGNED[\s\S]*TERMS OF THE LOAN[\s\S]*DECLARATION[\s\S]*Member copy/);
    expect(all).toContain('OWN NAME');
    expect(all).not.toMatch(/SURETY PERSON|911111111|922222222|PRIVATE STAFF|VCH777|Authorised Signatory|Copy of record/);
    expect(text.signatureSlots).toEqual([]);
  });
  it('an unknown layout is refused', () => expect(() => memberCopyLayout({ lines: ['x'], signatureSlots: [] })).toThrow());
});

describe('MemberLoanPagesService', () => {
  const build = (o: any = {}) => {
    const ds = { query: jest.fn(async (sql: string) => (o.query ? o.query(sql) : [])) };
    const data = { ownLoan: jest.fn(o.ownLoan ?? (async (_c: any, loanType: string, caseNo: string) => ({ loanType, caseNo, status: 'ACTIVE', needsOfficeVisit: false }))) };
    const query = { getEmiScheduleFromMaster: jest.fn(async () => ({ schedule: o.schedule ?? [{ status: 'Paid' }] })) };
    const repayment = { calculateEarlyClosure: jest.fn(o.quote ?? (async () => ({ closureDate: '2026-08-26', outstandingPrincipal: 100, closureInterest: 5, penalInterest: 1, finalClosureAmount: 106, loan: 'x', payableByMember: 1 }))) };
    const hold = { defaultClosureDate: jest.fn(async () => new Date('2026-08-26T00:00:00')), assertClosureDateAllowed: jest.fn(async (d: Date) => { if (d > new Date('2026-08-26T00:00:00')) throw new BadRequestException('no'); }) };
    const eligibility = { checkEligibilityForPanel: jest.fn(async (_m: string, amount: number, type: string) => ({ ...(o.rules?.[type] ?? rules()), loanAmount: amount })) };
    const s = new MemberLoanPagesService(ds as any, flags(o.on) as any, data as any, query as any, repayment as any, hold as any, eligibility as any, {} as any);
    return { s, ds, data, repayment, eligibility };
  };

  it('every page is "not found" while its switch is off', async () => {
    const { s, ds } = build({ on: false });
    const all = [s.suretyLoans(ME), s.closureQuote(ME, 'RLN', '1'), s.borrow(ME), s.papers(ME, 'RLN', '1'), s.paperPdf(ME, 'RLN', '1', '1')];
    expect(await Promise.all(all.map(codeOf))).toEqual(Array(5).fill('FEATURE_DISABLED'));
    expect(ds.query).not.toHaveBeenCalled();
  });

  it('the switches start off and never change an existing one', async () => {
    const { s, ds } = build();
    await s.onModuleInit();
    expect(ds.query.mock.calls[0][0]).toMatch(/'closure', false[\s\S]*'borrow', false[\s\S]*'papers', false[\s\S]*ON CONFLICT \(key\) DO NOTHING/);
  });

  describe('surety', () => {
    const query = (sql: string) => (sql.includes('g1mbno') ? [{ mbno: '955555555', caseno: '77', loantype: 'RLN', name: 'A B' }] : []);
    it('only name, kind of loan and on time', async () => {
      const r = await build({ query }).s.suretyLoans(ME);
      expect(r.loans).toEqual([{ borrowerName: 'A B', loanType: 'RLN', loanTypeName: 'Regular loan', onTime: true }]);
      expect(JSON.stringify(r)).not.toMatch(/955555555|77/);
    });
    it('late', async () => expect((await build({ query, schedule: [{ status: 'Paid' }, { status: 'Overdue' }] }).s.suretyLoans(ME)).loans[0].onTime).toBe(false));
    it('nobody is called late on an account the office must check, or that cannot be read', async () => {
      const check = await build({ query, schedule: [{ status: 'Overdue' }], ownLoan: async () => ({ needsOfficeVisit: true }) }).s.suretyLoans(ME);
      const broken = await build({ query, ownLoan: async () => { throw new Error('x'); } }).s.suretyLoans(ME);
      expect([check.loans[0].onTime, broken.loans[0].onTime]).toEqual([null, null]);
    });
  });

  describe('early closure', () => {
    it('asks the desktop calculation for exactly the own loan, with the window options off', async () => {
      const { s, repayment } = build();
      expect(await s.closureQuote(ME, 'RLN', '12')).toEqual({ loan: { loanType: 'RLN', caseNo: '12', loanTypeName: 'Regular loan' }, onDay: '2026-08-26', principal: '100.00', interest: '5.00', penalty: '1.00', total: '106.00' });
      expect(repayment.calculateEarlyClosure).toHaveBeenCalledWith('12', expect.any(Date), 0, false, ME.mbno, false, false, 'RLN');
    });
    it.each([
      ['another member loan', { ownLoan: async () => { throw new NotFoundException({ code: 'LOAN_NOT_FOUND' }); } }, 'LOAN_NOT_FOUND'],
      ['finished loan', { ownLoan: async () => ({ status: 'CLOSED' }) }, 'LOAN_NOT_RUNNING'],
      ['the office must check the account', { ownLoan: async () => ({ status: 'ACTIVE', needsOfficeVisit: true }) }, 'CLOSURE_ASK_OFFICE'],
      ['an entry waits', { query: (q: string) => (q.includes('to_regclass') ? [{ ok: true }] : [{ voucher_no: 'V1' }]) }, 'LOAN_ENTRY_WAITING'],
      ['the desktop refuses, with amounts in its message', { quote: async () => { throw new BadRequestException('ledger 123.45'); } }, 'CLOSURE_ASK_OFFICE'],
    ])('%s: no quote', async (_n, o, code) => {
      const { s, repayment } = build(o);
      expect(await codeOf(s.closureQuote(ME, 'RLN', '12'))).toBe(code);
      if (!('quote' in o)) expect(repayment.calculateEarlyClosure).not.toHaveBeenCalled();
    });
    it('a day after the working date, before the last payment, or that does not exist is refused', async () => {
      const { s } = build({ query: (q: string) => (q.includes('GREATEST') ? [{ day: '2026-08-20' }] : []) });
      expect(await Promise.all(['2026-08-27', '2026-08-19', '2026-02-31'].map((d) => codeOf(s.closureQuote(ME, 'RLN', '1', d))))).toEqual(Array(3).fill('CLOSURE_DATE_NOT_ALLOWED'));
      expect(await codeOf(s.closureQuote(ME, 'RLN', '1', '2026-08-20'))).toBe('OK');
    });
  });

  describe('borrow', () => {
    const member = (retired: string) => (q: string) => (q.includes('flg_retire') ? [{ isactive: 'Y', flg_retire: retired, name: '' }] : q.includes('application_kind') ? [{ t: 'ALN' }] : []);
    it('one line per kind, checked once more by the desktop with the amount shown', async () => {
      const { s, eligibility } = build({ query: member('N'), rules: { ELN: rules({ rdBacked: true, maxLoanAmount: 0 }) } });
      const { loans } = await s.borrow(ME);
      expect(loans.map((l) => [l.loanType, l.status, l.reason, l.amount])).toEqual([['RLN', 'POSSIBLE', null, '100000.00'], ['ALN', 'NOT_NOW', 'APPLICATION_OPEN', null], ['ELN', 'NOT_NOW', 'NO_FREE_RD', null]]);
      expect(eligibility.checkEligibilityForPanel).toHaveBeenCalledWith(ME.mbno, 100000, 'RLN', { countSanctionedNotPaid: true });
    });
    it('retired: nothing', async () => expect((await build({ query: member('Y') }).s.borrow(ME)).loans.every((l) => l.reason === 'RETIRED')).toBe(true));
    it('rule off or a "no" from the desktop: ask the office', async () => {
      const { loans } = await build({ query: member('N'), rules: { RLN: rules({ ruleApplies: false }), ELN: rules({ isEligible: false }) } }).s.borrow(ME);
      expect([loans[0].status, loans[2].status]).toEqual(['ASK_OFFICE', 'ASK_OFFICE']);
    });
  });

  it('a paper number that is not in the own list is not found', async () => {
    const { s } = build({ query: () => [{ id: '5', agreed_on: '2026-08-26', agreement: AGREEMENT }] });
    expect(await s.papers(ME, 'RLN', '2')).toEqual({ papers: [{ id: '5', kind: 'NEW_AGREEMENT', agreedOn: '2026-08-26' }] });
    expect(await codeOf(s.paperPdf(ME, 'RLN', '2', '6'))).toBe('PAPER_NOT_FOUND');
  });
});

it('insurance: none, and the nominee', async () => {
  const ds = { query: jest.fn(async (q: string) => (q.includes('nominee_name') ? [{ name: 'N', relation: '' }] : [])) };
  expect(await new MemberInsuranceService(ds as any, flags() as any).insurance(ME)).toEqual({ asOf: expect.any(String), status: 'NONE', premiums: [], nominee: { name: 'N', relation: null } });
  expect(await codeOf(new MemberInsuranceService(ds as any, flags(false) as any).insurance(ME))).toBe('FEATURE_DISABLED');
});
