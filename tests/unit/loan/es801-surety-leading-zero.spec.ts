import { BadRequestException } from '@nestjs/common';
import { LoanSuretyService } from '../../../src/modules/loan/services-v2/loan-surety.service';
import { canonicalMemberNo, normaliseSurety, isRealSurety } from '../../../src/modules/loan/services-v2/case-no.util';

/** ES-801: 0900000003 is member 900000003, so a leading zero can not get past the self-surety / same-surety checks. */
function mk() {
  const members: Record<string, any> = {
    '900000003': { mbno: '900000003', isactive: 'Y', name: 'Borrower' },
    '8': { mbno: '8', isactive: 'Y', name: 'S One' },
    '9': { mbno: '9', isactive: 'Y', name: 'S Two' },
  };
  const route = (sql: string, p?: any[]) => {
    if (/FROM member_master/.test(sql)) return members[String(p![0])] ? [{ flg_retire: 'N', ...members[String(p![0])] }] : [];
    if (/FROM loan_pending\s+WHERE loancaseno/.test(sql)) return [{ mbno: '900000003', loancaseno: '889341', g1mbno: '1', g2mbno: '2', flg_paid: 'N', disbursed: false }];
    if (/UPDATE suretymaster/.test(sql)) return [{ mbno: '900000003' }];
    return [];
  };
  const qr: any = { connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: jest.fn(async (s: string, p?: any[]) => route(s, p)) };
  const ds: any = { query: jest.fn(async (s: string, p?: any[]) => route(s, p)), createQueryRunner: jest.fn(() => qr) };
  return { svc: new LoanSuretyService(ds), qr };
}

describe('ES-801 canonicalMemberNo / normaliseSurety', () => {
  it('drops leading zeros and spaces', () => {
    expect(canonicalMemberNo('0900000003')).toBe('900000003');
    expect(canonicalMemberNo(' 000900000003 ')).toBe('900000003');
    expect(canonicalMemberNo('900000003')).toBe('900000003');
  });
  it('leaves non-numeric text and blanks alone', () => {
    expect(canonicalMemberNo('abc')).toBe('abc');
    expect(canonicalMemberNo('')).toBe('');
    expect(canonicalMemberNo(null)).toBe('');
  });
  it('a surety with leading zeros is stored without them; blank / 0 / 000 still mean "no surety"', () => {
    expect(normaliseSurety('0008')).toBe('8');
    expect(normaliseSurety('000')).toBe('0');
    expect(isRealSurety('000')).toBe(false);
    expect(isRealSurety('0008')).toBe(true);
  });
});

describe('ES-801 Change Surety', () => {
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('the borrower with a leading zero is refused as his own surety (the ticket case)', async () => {
    const t = mk();
    await expect(t.svc.changeLoanSurety('889341', { surety1: '0900000003' })).rejects.toThrow(/cannot stand surety for his own loan/);
    expect(t.qr.query.mock.calls.some((c: any[]) => /UPDATE loan_pending/.test(c[0]))).toBe(false); // nothing written
    expect(t.qr.rollbackTransaction).toHaveBeenCalled();
  });
  it('several leading zeros, and surety 2, are caught the same way', async () => {
    await expect(mk().svc.changeLoanSurety('889341', { surety1: '8', surety2: '00900000003' })).rejects.toThrow(/own loan/);
  });
  it('the plain number is still refused', async () => {
    await expect(mk().svc.changeLoanSurety('889341', { surety1: '900000003' })).rejects.toThrow(/own loan/);
  });
  it('the same member typed with and without a leading zero is not two sureties', async () => {
    await expect(mk().svc.changeLoanSurety('889341', { surety1: '8', surety2: '008' })).rejects.toThrow(BadRequestException);
    await expect(mk().svc.changeLoanSurety('889341', { surety1: '8', surety2: '008' })).rejects.toThrow(/same member cannot be both sureties/);
  });
  it('two different members, one typed with a leading zero, are accepted and saved without the zero', async () => {
    const t = mk();
    const r = await t.svc.changeLoanSurety('889341', { surety1: '08', surety2: '9' });
    expect(r.success).toBe(true);
    const upd = t.qr.query.mock.calls.find((c: any[]) => /UPDATE loan_pending/.test(c[0]));
    expect(upd[1].slice(0, 2)).toEqual(['8', '9']);
  });
});
