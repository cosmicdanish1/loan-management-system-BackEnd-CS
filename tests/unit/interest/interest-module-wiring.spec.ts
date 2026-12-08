import 'reflect-metadata';
import { InterestModule } from '../../../src/modules/interest/interest.module';
import { RdModule } from '../../../src/modules/rd/rd.module';
import { GroupInsuranceModule } from '../../../src/modules/group-insurance/group-insurance.module';

// ES-781: InterestService takes the RD closing engine and the group insurance service as @Optional() providers. If their
// modules are not imported, Nest injects undefined and Yearly Fund Process answers "engine is not available" every time.
describe('InterestModule wiring (ES-781)', () => {
  const imports: unknown[] = Reflect.getMetadata('imports', InterestModule) || [];

  it('imports RdModule so the RD/CD year-end engine is injected', () => {
    expect(imports).toContain(RdModule);
  });

  it('imports GroupInsuranceModule so the insurance step is injected', () => {
    expect(imports).toContain(GroupInsuranceModule);
  });
});
