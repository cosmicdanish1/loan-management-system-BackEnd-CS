// ES-802: the Application and the Sanction use ONE maximum-exposure limit per loan type (the card in Business Rules, else the general limit).
import { BadRequestException } from '@nestjs/common';
import { LoanEligibilityService } from '../../../src/modules/loan/services-v2/loan-eligibility.service';

const make = (o: { aln?: number; rln?: number; general?: number; outstanding?: number; sanctionedNotPaid?: number; cardFails?: boolean }) => {
  const ds: any = {
    query: jest.fn(async (sql: string, params?: any[]) => {
      if (/FROM busrules/.test(sql)) {
        if (o.cardFails) throw new Error('no busrules');
        return [{ max_amt: /alnmaxloanamt/.test(sql) ? (o.aln ?? 0) : (o.rln ?? 0) }];
      }
      if (/FROM system_configs/.test(sql)) {
        const key = params?.[0];
        if (key === 'RULE_LOAN_R_MAX_LIMIT') return [{ value: String(o.general ?? 1000000) }];
        if (key === 'RULE_LOAN_R_LIMIT_CALC') return [{ value: 'OUTSTANDING_PLUS_NEW' }];
        if (/RULE_LOAN_ELIGIBILITY_APPLY/.test(String(key))) return [{ value: 'true' }];
        return [];
      }
      if (/FROM member_balances/.test(sql)) return [{ total: o.outstanding ?? 0, shares: 0 }];
      if (/FROM loan_pending/.test(sql)) return [{ total: o.sanctionedNotPaid ?? 0 }];
      return [];
    }),
  };
  const rdEvents: any = { getTotalCurrentHoldings: jest.fn().mockResolvedValue(0) };
  return new LoanEligibilityService(ds, rdEvents, null as any);
};

describe('ES-802 getMaxExposureLimit', () => {
  it('Emergency uses the ALN card', async () => expect(await make({ aln: 300000, general: 1000000 }).getMaxExposureLimit('ALN')).toBe(300000));
  it('Regular uses the RLN card', async () => expect(await make({ rln: 700000, general: 1000000 }).getMaxExposureLimit('RLN')).toBe(700000));
  it('an empty card falls back to the general limit', async () => expect(await make({ aln: 0, general: 900000 }).getMaxExposureLimit('ALN')).toBe(900000));
  it('an unreadable card falls back to the general limit', async () => expect(await make({ cardFails: true, general: 800000 }).getMaxExposureLimit('RLN')).toBe(800000));
});

describe('ES-802 Sanction check uses the same limit as the Application', () => {
  it('Emergency loan over the 300,000 card is refused at Sanction (before: allowed up to 1,000,000)', async () => {
    const svc = make({ aln: 300000, general: 1000000, outstanding: 0 });
    await expect(svc.assertWithinExposureLimit('1', 400000, 'ALN', '9')).rejects.toThrow(/maximum limit of ₹3,00,000/);
  });
  it('counts sanctioned-not-paid loans against the card limit', async () => {
    const svc = make({ aln: 300000, outstanding: 100000, sanctionedNotPaid: 150000 });
    await expect(svc.assertWithinExposureLimit('1', 100000, 'ALN', '9')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.assertWithinExposureLimit('1', 50000, 'ALN', '9')).resolves.toBeUndefined();
  });
});

describe('ES-802 Application check uses the same limit and counts sanctioned-not-paid', () => {
  it('Emergency exposure above the card (balance + sanctioned unpaid + new) is refused at application', async () => {
    const svc = make({ aln: 300000, outstanding: 100000, sanctionedNotPaid: 150000 });
    await expect(svc.enforceEligibility('1', 100000, 'ALN')).rejects.toThrow(/maximum limit/);
  });
  it('exposure within the card passes the limit check', async () => {
    const svc = make({ aln: 300000, outstanding: 100000, sanctionedNotPaid: 100000 });
    await expect(svc.enforceEligibility('1', 50000, 'ALN')).resolves.toBeUndefined();
  });
});
