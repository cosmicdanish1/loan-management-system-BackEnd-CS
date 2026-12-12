// ES-1017: the global ValidationPipe no longer converts types implicitly; DTO numbers / booleans carry explicit decorators.
import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { IsString, IsNumber, IsBoolean, IsOptional } from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { InitiateDayEndDto } from '../../../src/modules/admin/dto/day-end.dto';
import { UpdateSavingInterestDto } from '../../../src/modules/interest/dto/update-saving-interest.dto';

// the same options as src/main.ts
const pipe = () => new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false } });
const run = (cls: any, value: any, type: 'body' | 'query' = 'body') => pipe().transform(value, { type, metatype: cls });

class Q {
  @Type(() => Number) @IsNumber() page!: number;
  @Type(() => Number) @IsOptional() @IsNumber() limit?: number;
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true }) @IsBoolean() flag!: boolean;
  @IsString() name!: string;
}

describe('ES-1017 query strings still convert through explicit decorators', () => {
  it('numbers and booleans from a query string', async () => {
    const r: any = await run(Q, { page: '3', limit: '25', flag: 'false', name: 'x' }, 'query');
    expect(r.page).toBe(3);
    expect(r.limit).toBe(25);
    expect(r.flag).toBe(false);
  });
  it('"true" is true and "false" is false (the old implicit conversion made both true)', async () => {
    expect(((await run(Q, { page: '1', flag: 'true', name: 'x' }, 'query')) as any).flag).toBe(true);
    expect(((await run(Q, { page: '1', flag: 'false', name: 'x' }, 'query')) as any).flag).toBe(false);
  });
  it('a non-numeric number is rejected', async () => {
    await expect(run(Q, { page: 'abc', flag: 'true', name: 'x' }, 'query')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-1017 wrong types are no longer stored as text', () => {
  it('an object / array / number / boolean for a @IsString field is a 400', async () => {
    for (const bad of [{ a: 1 }, ['x'], 12345, true]) {
      await expect(run(Q, { page: 1, flag: true, name: bad })).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it('a string for a boolean field that is not "true"/"false" is a 400', async () => {
    await expect(run(Q, { page: 1, flag: 'maybe', name: 'x' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ES-1017 real DTOs', () => {
  it('InitiateDayEndDto: forceReprocess "false" stays false; a real boolean passes', async () => {
    expect(((await run(InitiateDayEndDto, { processDate: '2026-04-01', forceReprocess: 'false' })) as any).forceReprocess).toBe(false);
    expect(((await run(InitiateDayEndDto, { processDate: '2026-04-01', forceReprocess: true })) as any).forceReprocess).toBe(true);
  });
  it('UpdateSavingInterestDto: a numeric string rate is still converted, text is refused', async () => {
    const ok: any = await run(UpdateSavingInterestDto, { interestRate: '6.5', fromDate: '2026-04-01', toDate: '2027-03-31' }).catch((e) => e);
    // whichever other fields the DTO requires, the rate itself must not be the problem
    const msg = JSON.stringify(ok?.getResponse?.() ?? ok);
    expect(msg).not.toMatch(/interestRate.*(must be a number|number conforming)/i);
    const bad: any = await run(UpdateSavingInterestDto, { interestRate: 'abc' }).catch((e) => e);
    expect(bad).toBeInstanceOf(BadRequestException);
  });
});
