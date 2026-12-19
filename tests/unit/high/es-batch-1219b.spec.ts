import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { parseAmountInput } from '../../../src/common/pipes/query-parse.pipes';
import { MemberNoPipe } from '../../../src/modules/member/pipes/member-no.pipe';
import { RdMemberConfigService } from '../../../src/modules/rd/services/rd-member-config.service';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';

const src = (p: string) => fs.readFileSync(path.join(__dirname, '../../../src', p), 'utf8');

describe('ES-1163 RD amounts and member numbers', () => {
  it('parseAmountInput accepts numbers and digit text only', () => {
    expect(parseAmountInput(250.5, 'amount')).toBe(250.5);
    expect(parseAmountInput('300', 'amount')).toBe(300);
    for (const bad of [true, false, [5], {}, null, undefined, '', 'abc', NaN, Infinity]) {
      expect(() => parseAmountInput(bad, 'amount')).toThrow(BadRequestException);
    }
  });
  it('the three RD controllers use it and the member pipe', () => {
    for (const f of ['rd-member-config', 'rd-repayment', 'rd-balance-events']) {
      expect(src(`modules/rd/controllers/${f}.controller.ts`)).toMatch(/parseAmountInput\(/);
    }
    for (const f of ['rd-repayment', 'rd-balance-events']) {
      const t = src(`modules/rd/controllers/${f}.controller.ts`);
      expect(t).not.toMatch(/@Param\('mbno'\) mbno/);
      expect(t).toMatch(/MemberNoPipe/);
    }
    expect(() => new MemberNoPipe().transform('abc', { data: 'mbno' } as any)).toThrow(BadRequestException);
  });
  it('monthly RD amount with more than 2 decimals is refused', async () => {
    const svc = new RdMemberConfigService({ query: jest.fn() } as any, {} as any);
    await expect(svc.setMonthlyAmount('990042505', 1, 250.555, 'u')).rejects.toThrow(/2 decimal|decimal/i);
  });
});

describe('ES-1162 sanction of a missing case', () => {
  it('answers 404, not 500', async () => {
    const ds: any = { query: jest.fn().mockResolvedValue([]) };
    const svc: any = new LoanSanctionService(ds, { isReagreementCase: async () => false } as any);
    await expect(
      svc.updateLoanSanction("777777", { sanctionedAmount: 100, noOfInstallments: 12 }, 'u'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ES-1174 month-end snapshot input', () => {
  const ctrl: any = new (LoanV2Controller as any)(...new Array(10).fill({}));
  it('refuses an array / boolean month or year', async () => {
    for (const body of [{ month: [12], year: 2026 }, { month: 12, year: [2026] }, { month: true, year: 2026 }]) {
      await expect(ctrl.captureMonthEndSnapshot(body, {})).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it('history route refuses a text member number', async () => {
    await expect(ctrl.getMemberMonthEndHistory('abc')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-1173 usermaster primary key', () => {
  it('looks for the key before adding it', () => {
    const t = src('modules/admin/services/user-management.service.ts');
    expect(t).toMatch(/pg_constraint[\s\S]{0,200}contype = 'p'[\s\S]{0,300}ADD PRIMARY KEY/);
  });
});
