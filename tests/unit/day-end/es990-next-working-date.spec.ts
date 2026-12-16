// ES-990: Close Day sends nextWorkingDate; the request must be accepted and the chosen date used.
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { InitiateDayEndDto } from '../../../src/modules/admin/dto/day-end.dto';
import { DayEndService } from '../../../src/modules/admin/services/day-end.service';

const day = (t: string) => { const [y, m, d] = t.split('-').map(Number); return new Date(y, m - 1, d); };
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const check = (body: any) => pipe.transform(body, { type: 'body', metatype: InitiateDayEndDto });

describe('ES-990 request is accepted (the screen sends nextWorkingDate)', () => {
  it('processDate + nextWorkingDate passes the same validation the server runs', async () => {
    const out: any = await check({ processDate: '2024-01-15', nextWorkingDate: '2024-01-17' });
    expect(out.nextWorkingDate).toBe('2024-01-17');
  });
  it('the old request without it still works', async () => {
    await expect(check({ processDate: '2024-01-15' })).resolves.toBeDefined();
  });
  it('a date that is not a date is refused', async () => {
    await expect(check({ processDate: '2024-01-15', nextWorkingDate: 'tomorrow' })).rejects.toBeInstanceOf(BadRequestException);
  });
  it('other unknown fields are still refused', async () => {
    await expect(check({ processDate: '2024-01-15', nothing: 1 })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-990 resolveNextWorkingDate', () => {
  const p = day('2024-01-15');
  it('nothing sent -> undefined (the service uses the next day)', () => {
    expect(DayEndService.resolveNextWorkingDate(p, undefined)).toBeUndefined();
    expect(DayEndService.resolveNextWorkingDate(p, '')).toBeUndefined();
  });
  it('the next day and a later day after a holiday are accepted', () => {
    expect(DayEndService.resolveNextWorkingDate(p, '2024-01-16')).toEqual(day('2024-01-16'));
    expect(DayEndService.resolveNextWorkingDate(p, '2024-01-18')).toEqual(day('2024-01-18'));
  });
  it('the same day or an earlier day is refused', () => {
    expect(() => DayEndService.resolveNextWorkingDate(p, '2024-01-15')).toThrow(/after the day being closed/);
    expect(() => DayEndService.resolveNextWorkingDate(p, '2024-01-10')).toThrow(/after the day being closed/);
  });
  it('more than 31 days ahead is refused; exactly 31 is fine', () => {
    expect(() => DayEndService.resolveNextWorkingDate(p, '2024-02-16')).toThrow(/more than 31 days/);
    expect(DayEndService.resolveNextWorkingDate(p, '2024-02-15')).toEqual(day('2024-02-15'));
  });
  it('an impossible date such as 2024-02-31 is refused', () => {
    expect(() => DayEndService.resolveNextWorkingDate(p, '2024-02-31')).toThrow(/not a valid date/);
  });
});

describe('ES-990 initiateDayEnd hands the chosen date to the run', () => {
  const make = () => {
    const qr: any = {
      connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql: string) => (/MAX\(id\)/.test(sql) ? [{ next_id: 1 }] : [])),
      manager: { getRepository: () => ({ findOne: jest.fn(async () => null), create: jest.fn((x: any) => ({ ...x, getDuration: () => 0 })), save: jest.fn(async (x: any) => x) }) },
    };
    const ds: any = { createQueryRunner: jest.fn(() => qr), query: jest.fn(async () => [{ working_date: '2024-01-15' }]) };
    const svc = new DayEndService({} as any, {} as any, {} as any, {} as any, ds, {} as any);
    const run = jest.spyOn(svc as any, 'executeDayEndProcess').mockResolvedValue(undefined);
    jest.spyOn(svc as any, 'mapToResponseDto').mockImplementation((x: any) => ({ id: x.id }));
    return { svc, run, qr };
  };
  it('passes the date the user chose', async () => {
    const { svc, run } = make();
    await svc.initiateDayEnd({ processDate: '2024-01-15', nextWorkingDate: '2024-01-18' } as any, 1);
    expect(run).toHaveBeenCalledWith(1, day('2024-01-18'));
  });
  it('passes nothing when none was sent (the 11:30 PM job)', async () => {
    const { svc, run } = make();
    await svc.initiateDayEnd({ processDate: '2024-01-15' } as any, 0);
    expect(run).toHaveBeenCalledWith(1, undefined);
  });
  it('a bad date is refused before anything is written', async () => {
    const { svc, run, qr } = make();
    await expect(svc.initiateDayEnd({ processDate: '2024-01-15', nextWorkingDate: '2024-01-10' } as any, 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(run).not.toHaveBeenCalled();
    expect(qr.startTransaction).not.toHaveBeenCalled();
  });
});
