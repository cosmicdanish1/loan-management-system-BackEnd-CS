import { BadRequestException } from '@nestjs/common';
import { hasAtMostTwoDecimals, assertTwoDecimals } from '../../../src/modules/shared/utils/money';
import { RdBalanceEventsService } from '../../../src/modules/rd/services/rd-balance-events.service';
import { RdRepaymentService } from '../../../src/modules/rd/services/rd-repayment.service';
import { ShortRecoveryService } from '../../../src/modules/transaction/services-v2/short-recovery.service';
import { ShortRecoveryController } from '../../../src/modules/transaction/short-recovery.controller';
import { localDateText, DayEndService } from '../../../src/modules/admin/services/day-end.service';

describe('ES-846 / ES-1029: whole paise only', () => {
  it.each([0.01, 1, 100.55, 100.5, 12000.1, 0.07, 1234567.89])('%p is accepted', (v) => expect(hasAtMostTwoDecimals(v)).toBe(true));
  it.each([100.555, 0.005, 12000.005, 780.005, 0.001, 1.999])('%p is refused', (v) => expect(hasAtMostTwoDecimals(v)).toBe(false));
  it('NaN and Infinity are refused', () => {
    expect(hasAtMostTwoDecimals(NaN)).toBe(false);
    expect(hasAtMostTwoDecimals(Infinity)).toBe(false);
  });
  it('assertTwoDecimals throws a 400 that names the field', () => {
    expect(() => assertTwoDecimals(100.555, 'Payment amount')).toThrow(BadRequestException);
    expect(() => assertTwoDecimals(100.555, 'Payment amount')).toThrow(/Payment amount.*2 decimal/);
    expect(() => assertTwoDecimals(100.55, 'x')).not.toThrow();
  });
});

describe('ES-846 RD/CD repayment and withdrawal refuse more than 2 decimals', () => {
  it('repayment', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => { if (/yearend|rd_member|member_master|rd_installment/.test(sql)) throw new Error('must not reach the data'); return []; }) };
    const svc = new RdRepaymentService(ds, undefined as any);
    await expect(svc.recordPayment('990042446', 1, 9, 2026, 100.555, new Date(), undefined, 'u'))
      .rejects.toThrow(/2 decimal/);
  });
  it('withdrawal', async () => {
    const ds: any = { query: jest.fn(async () => []) };
    const svc = new RdBalanceEventsService(ds, {} as any, { getNextVoucherNumber: jest.fn() } as any);
    await expect(svc.withdrawAndPost('990042446', 1, 0.005, new Date(), 'u')).rejects.toThrow(/2 decimal/);
    expect(ds.query).not.toHaveBeenCalled(); // refused before even the posting date is read
  });
});

describe('ES-848 withdrawal year must be the year of the posting date', () => {
  function mk(yearRows: any[]) {
    const run = jest.fn(async (sql: string) => {
      if (/start_date <= \$1::date/.test(sql)) return yearRows;
      return [];
    });
    const ds: any = { query: run, createQueryRunner: jest.fn(() => { throw new Error('no transaction before the year is checked'); }) };
    return { svc: new RdBalanceEventsService(ds, {} as any, { getNextVoucherNumber: jest.fn() } as any), ds };
  }
  it.each([99, 2])('year %p that is not the current year is refused', async (y) => {
    const t = mk([{ yearcode: 1 }]);
    await expect(t.svc.withdrawAndPost('990042446', y, 10, new Date(), 'u')).rejects.toThrow(/financial year 1/);
    expect(t.ds.createQueryRunner).not.toHaveBeenCalled();
  });
  it('a date outside every year is refused', async () => {
    const t = mk([]);
    await expect(t.svc.withdrawAndPost('990042446', 1, 10, new Date(), 'u')).rejects.toThrow(/No financial year covers/);
  });
});

describe('ES-875 Modify Short Recovery', () => {
  function mk(over: Partial<{ closedDay: boolean }> = {}) {
    const saved: any[] = [];
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => {
        if (/to_regclass/.test(sql)) return [{ t: null }];
        if (/FROM getworkingdate/.test(sql) && /SELECT working_date/.test(sql)) return [{ d: '2026-12-10' }];
        if (/FROM getworkingdate/.test(sql)) return over.closedDay ? [{ x: 1 }] : [];
        if (/FROM yearend/.test(sql)) return [];
        if (/FROM demand_master/.test(sql)) return [{ dmnd_srno: 5, totaldemand: 100, balance_for_month: 40, demand_posted: 'Y' }];
        return [];
      }),
      manager: { save: jest.fn(async (_e: any, row: any) => { saved.push(row); return row; }) },
    };
    const ds: any = { createQueryRunner: () => qr, query: qr.query };
    return { svc: new ShortRecoveryService({} as any, {} as any, ds), qr, saved };
  }
  it('the audit row carries the signed-in user', async () => {
    const t = mk();
    await t.svc.adjust('2030-1-990042289', 'test', 0.5, 'Test_v4');
    expect(t.saved[0].adjustedBy).toBe('Test_v4');
  });
  it('the controller hands the JWT user to the service', () => {
    const svc: any = { adjust: jest.fn() };
    new ShortRecoveryController(svc).adjust({ demandId: 'd', reason: 'r', amount: 1 }, { user: { username: 'Test_v4' } });
    expect(svc.adjust).toHaveBeenCalledWith('d', 'r', 1, 'Test_v4');
  });
  it('more than 2 decimals is refused and rolled back', async () => {
    const t = mk();
    await expect(t.svc.adjust('2030-1-990042289', 'r', 0.555, 'u')).rejects.toThrow(/2 decimal/);
    expect(t.qr.rollbackTransaction).toHaveBeenCalled();
    expect(t.saved).toHaveLength(0);
  });
  it('a closed day refuses the write-off', async () => {
    const t = mk({ closedDay: true });
    await expect(t.svc.adjust('2030-1-990042289', 'r', 0.5, 'u')).rejects.toThrow(/closed/);
    expect(t.saved).toHaveLength(0);
  });
});

describe('ES-1030 Day End dates are the local calendar day', () => {
  it('localDateText of an IST midnight is that day, not the day before', () => {
    expect(localDateText(new Date(2026, 11, 10, 0, 0, 0))).toBe('2026-12-10');
    expect(localDateText(new Date(2026, 0, 1))).toBe('2026-01-01');
    expect(localDateText(new Date(2026, 11, 31, 23, 59))).toBe('2026-12-31');
  });
  function svcWithPending(pending: Date) {
    const ds: any = { query: jest.fn(async () => [{ working_date: pending }]), createQueryRunner: jest.fn(() => { throw new Error('stop: the date check passed'); }) };
    const svc: any = Object.create(DayEndService.prototype);
    svc.dataSource = ds;
    return svc as DayEndService;
  }
  it('a request for the previous (closed) day is refused', async () => {
    const svc = svcWithPending(new Date(2026, 11, 10));
    await expect(svc.initiateDayEnd({ processDate: '2026-12-09' } as any, 5)).rejects.toThrow(/closes the working date 2026-12-10, not 2026-12-09/);
  });
  it('the pending day itself passes the date check', async () => {
    const svc = svcWithPending(new Date(2026, 11, 10));
    await expect(svc.initiateDayEnd({ processDate: '2026-12-10' } as any, 5)).rejects.toThrow(/stop: the date check passed/);
  });
});
