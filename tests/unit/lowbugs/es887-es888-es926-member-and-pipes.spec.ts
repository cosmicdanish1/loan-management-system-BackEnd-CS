import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MemberCrudService } from '../../../src/modules/member/services-v2/member-crud.service';
import { SequenceGeneratorService } from '../../../src/modules/shared/services/sequence-generator.service';
import { MemberNoPipe } from '../../../src/modules/member/pipes/member-no.pipe';
import { isDate } from '../../../src/modules/society-calendar/society-calendar.service';
import { likeTerm } from '../../../src/modules/utility/services/search.service';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { VoucherService } from '../../../src/modules/transaction/services-v2/voucher.service';
import {
  BoundedIntQueryPipe, IntRangePipe, ParseIdPipe, ParseOptionalBoolPipe, parseDateInput,
} from '../../../src/common/pipes/query-parse.pipes';

const crud = () => Object.create(MemberCrudService.prototype) as any;
const ok = { f_name: 'Asha', officeno: '5', dob: '1980-01-01', memb_date: '2020-01-01', dor: '2040-01-01' };
const msgs = (fn: () => void): string[] => {
  try { fn(); } catch (e: any) { return e.getResponse().message; }
  return [];
};

describe('ES-887 member save date and field checks', () => {
  it('a valid member passes', () => { expect(msgs(() => crud().assertMemberFields({ ...ok }))).toEqual([]); });
  it('1990-02-31 is refused with a field message, not a database error', () => {
    expect(msgs(() => crud().assertMemberFields({ ...ok, dob: '1990-02-31' }))).toContain('Date of birth must be a valid date.');
  });
  it('isRealDate accepts real days and ISO times, refuses rolled-over days', () => {
    expect(MemberCrudService.isRealDate('2024-02-29')).toBe(true);
    expect(MemberCrudService.isRealDate('2023-02-29')).toBe(false);
    expect(MemberCrudService.isRealDate('2026-04-31')).toBe(false);
    expect(MemberCrudService.isRealDate('2026-08-26T10:00:00.000Z')).toBe(true);
    expect(MemberCrudService.isRealDate(new Date('2026-01-01'))).toBe(true);
  });
  it('a membership date in the future is refused', () => {
    expect(msgs(() => crud().assertMemberFields({ ...ok, memb_date: '2099-01-01', dor: null }))).toContain('Membership date cannot be in the future.');
  });
  it('retirement before membership is refused', () => {
    expect(msgs(() => crud().assertMemberFields({ ...ok, memb_date: '2026-08-26', dor: '2020-01-01' }))).toContain('Retirement date cannot be before the membership date.');
  });
  it('officeno "abc" and mbno "12abc" are field messages', () => {
    const m = msgs(() => crud().assertMemberFields({ ...ok, officeno: 'abc', mbno: '12abc' }));
    expect(m).toContain('Office must be a number.');
    expect(m).toContain('Member number must be digits only (or "auto" for a new member).');
  });
  it('mbno "auto" is fine', () => { expect(msgs(() => crud().assertMemberFields({ ...ok, mbno: 'auto' }))).toEqual([]); });
  it('an old member whose stored future date is unchanged can still be edited', () => {
    const existing = { memb_date: '2099-01-01', dob: '1980-01-01', dor: null };
    expect(msgs(() => crud().assertMemberFields({ ...ok, memb_date: '2099-01-01', dor: null }, existing))).toEqual([]);
  });
});

describe('ES-887 the member number is taken inside the transaction', () => {
  it('uses the runner it is given and never the shared connection', async () => {
    const ds: any = { query: jest.fn(async () => { throw new Error('shared connection must not be used'); }) };
    const runner: any = { query: jest.fn(async (sql: string) => (/INSERT INTO sequence_master/.test(sql) ? [{ last_value: '990000005' }] : [])) };
    const svc = new SequenceGeneratorService(ds, {} as any);
    await expect(svc.generateNextMemberNumber(runner)).resolves.toBe('990000005');
    expect(runner.query).toHaveBeenCalledTimes(2);
    expect(ds.query).not.toHaveBeenCalled();
  });
  it('without a runner it still works on the shared connection', async () => {
    const ds: any = { query: jest.fn(async (sql: string) => (/INSERT INTO sequence_master/.test(sql) ? [{ last_value: '990000006' }] : [])) };
    await expect(new SequenceGeneratorService(ds, {} as any).generateNextMemberNumber()).resolves.toBe('990000006');
  });
});

describe('ES-888 GET /members and /members/statistics read member_master', () => {
  const mk = (rows: any[] = [], n = 0) => {
    const ds: any = { query: jest.fn(async (sql: string) => (/COUNT\(\*\)::int AS n/.test(sql) ? [{ n }] : rows)) };
    const svc = crud(); svc.dataSource = ds; return { svc, ds };
  };
  it('lists from member_master with paging and a status label', async () => {
    const { svc, ds } = mk([{ mbno: '990000001', f_name: 'A', l_name: 'B', isactive: 'Y' }], 41);
    const r = await svc.findAll({ page: 2, limit: 10 } as any);
    expect(ds.query.mock.calls.every((c: any[]) => /member_master/.test(c[0]))).toBe(true);
    expect(r.data[0]).toMatchObject({ memberNumber: '990000001', status: 'ACTIVE' });
    expect(r.pagination).toEqual({ page: 2, limit: 10, total: 41, pages: 5 });
    expect(ds.query.mock.calls[1][1].slice(-2)).toEqual([10, 10]);
  });
  it('a typed % is searched as itself and the limit is capped at 100', async () => {
    const { svc, ds } = mk();
    await svc.findAll({ search: '%', limit: 100000 } as any);
    expect(ds.query.mock.calls[0][1][0]).toBe('%\\%%');
    expect(ds.query.mock.calls[1][1].slice(-2)[0]).toBe(100);
  });
  it('sort column is whitelisted (no SQL from the query string)', async () => {
    const { svc, ds } = mk();
    await svc.findAll({ sortBy: 'mbno; DROP TABLE x', sortOrder: 'asc;--' } as any);
    expect(ds.query.mock.calls[1][0]).toMatch(/ORDER BY mbno DESC/);
  });
  it('status ACTIVE / INACTIVE filter on isactive', async () => {
    const a = mk(); await a.svc.findAll({ status: 'ACTIVE' } as any);
    expect(a.ds.query.mock.calls[0][0]).toContain("isactive = 'Y'");
    const i = mk(); await i.svc.findAll({ status: 'INACTIVE' } as any);
    expect(i.ds.query.mock.calls[0][0]).toContain("isactive = 'N'");
  });
  it('statistics are real counts', async () => {
    const svc = crud(); svc.dataSource = { query: jest.fn(async () => [{ total: 7745, active: 7600, inactive: 97 }]) };
    expect(await svc.getStatistics()).toEqual({ totalMembers: 7745, activeMembers: 7600, inactiveMembers: 97, suspendedMembers: 0 });
  });
});

describe('ES-926 / ES-940 / ES-942 / ES-944 shared input handling', () => {
  it('Society Calendar rejects 2026-02-30 but accepts real days', () => {
    expect(isDate('2026-02-30')).toBe(false);
    expect(isDate('2026-02-28')).toBe(true);
    expect(isDate('2024-02-29')).toBe(true);
    expect(isDate('26-02-28')).toBe(false);
    expect(isDate(20260228)).toBe(false);
  });
  it('MemberNoPipe: digits pass, text is a 400 naming the field', () => {
    const p = new MemberNoPipe();
    expect(p.transform('30001358', { type: 'param', data: 'mbno' } as any)).toBe('30001358');
    expect(() => p.transform('abc', { type: 'param', data: 'mbno' } as any)).toThrow('mbno must be a number');
    expect(() => p.transform('12abc', { type: 'param' } as any)).toThrow(BadRequestException);
    expect(() => p.transform('1234567890123', { type: 'param' } as any)).toThrow(BadRequestException);
  });
  it('ParseOptionalBoolPipe: true/false/1/0, absent stays undefined, junk is a 400', () => {
    const p = new ParseOptionalBoolPipe(); const m: any = { data: 'isActive' };
    expect(p.transform('1', m)).toBe(true); expect(p.transform('TRUE', m)).toBe(true);
    expect(p.transform('0', m)).toBe(false); expect(p.transform('false', m)).toBe(false);
    expect(p.transform(undefined, m)).toBeUndefined(); expect(p.transform('', m)).toBeUndefined();
    expect(() => p.transform('abc', m)).toThrow('isActive must be true or false');
  });
  it('IntRangePipe: page=-3 and limit=99999999 are 400s', () => {
    expect(() => new IntRangePipe('page', 1, 1000).transform(-3)).toThrow('page must be 1 or more');
    expect(() => new IntRangePipe('limit', 1, 100).transform(99999999)).toThrow('limit must be 100 or less');
    expect(new IntRangePipe('limit', 1, 100).transform(10)).toBe(10);
  });
  it('ParseIdPipe: text is 400, an id too big for int4 is 404, never a database error', () => {
    const p = new ParseIdPipe();
    expect(p.transform('42')).toBe(42);
    expect(() => p.transform('abc')).toThrow(BadRequestException);
    expect(() => p.transform('99999999999')).toThrow(NotFoundException);
    expect(() => p.transform('0')).toThrow(NotFoundException);
  });
  it('BoundedIntQueryPipe: default when absent, bounds enforced, junk refused', () => {
    const p = new BoundedIntQueryPipe('limit', 200, 1, 1000);
    expect(p.transform(undefined)).toBe(200); expect(p.transform('50')).toBe(50);
    expect(() => p.transform('abc')).toThrow('limit must be a whole number');
    expect(() => p.transform('-5')).toThrow('limit must be 1 or more');
    expect(() => new BoundedIntQueryPipe('offset', 0, 0, 100).transform('-5')).toThrow('offset must be 0 or more');
  });
  it('parseDateInput: real dates pass, garbage and impossible days are a 400', () => {
    expect(parseDateInput('2026-03-31', 'asOfDate')).toBeInstanceOf(Date);
    expect(() => parseDateInput('garbage', 'asOfDate')).toThrow('asOfDate must be a valid date');
    expect(() => parseDateInput('2026-02-30', 'paidDate')).toThrow('paidDate must be a valid date');
  });
  it('likeTerm escapes % _ and backslash', () => {
    expect(likeTerm('%')).toBe('%\\%%'); expect(likeTerm('a_b')).toBe('%a\\_b%'); expect(likeTerm('a\\b')).toBe('%a\\\\b%');
  });
});

describe('ES-926 utilities balance / eligibility fail loudly', () => {
  const svc = (rows: any[] = []) => { const s = Object.create(UtilitiesService.prototype) as any; s.logger = { log: jest.fn(), error: jest.fn() }; s.dataSource = { query: jest.fn(async () => rows) }; return s; };
  it('a text member number is a 400 and does not touch the database', async () => {
    const s = svc();
    await expect(s.getMemberBalance('abc')).rejects.toThrow(BadRequestException);
    await expect(s.getMemberEligibility('abc')).rejects.toThrow(BadRequestException);
    expect(s.dataSource.query).not.toHaveBeenCalled();
  });
  it('an unknown member is a 404, not a 200 with null', async () => {
    await expect(svc([]).getMemberBalance('777777777')).rejects.toThrow(NotFoundException);
    await expect(svc([]).getMemberEligibility('777777777')).rejects.toThrow(NotFoundException);
  });
  it('a database failure is thrown, not hidden as null / empty', async () => {
    const s = svc(); s.dataSource.query = jest.fn(async () => { throw new Error('boom'); });
    await expect(s.getMemberBalance('5')).rejects.toThrow('boom');
    await expect(s.getLoanRates()).rejects.toThrow('boom');
  });
});

describe('ES-940 unknown voucher is 404', () => {
  it('404 for a voucher that is not pending; found one is returned', async () => {
    const s = Object.create(VoucherService.prototype) as any;
    s.getPendingVouchers = jest.fn(async () => [{ voucherNo: 'V1' }]);
    await expect(s.getVoucherDetails('ZZNOPE')).rejects.toThrow(NotFoundException);
    await expect(s.getVoucherDetails('V1')).resolves.toEqual({ voucherNo: 'V1' });
  });
});
