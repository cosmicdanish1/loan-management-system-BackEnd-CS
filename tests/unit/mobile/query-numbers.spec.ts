import { ValidationPipe } from '@nestjs/common';
import { MemberDataController } from '../../../src/modules/mobile/data/member-data.controller';

// same options as main.ts: numbers in the address line need an explicit @Type
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false } });

describe('mobile page limit', () => {
  const metatype = Reflect.getMetadata('design:paramtypes', MemberDataController.prototype, 'ledger')[1];
  const check = (limit: string) => pipe.transform({ from: '2026-01-01', to: '2026-02-01', limit }, { type: 'query', metatype });

  it('accepts a limit sent as text', async () => {
    await expect(check('50')).resolves.toMatchObject({ limit: 50 });
  });
  it('still refuses a limit that is not a whole number from 1 to 100', async () => {
    for (const bad of ['0', '101', '2.5', 'abc']) await expect(check(bad)).rejects.toBeDefined();
  });
});
