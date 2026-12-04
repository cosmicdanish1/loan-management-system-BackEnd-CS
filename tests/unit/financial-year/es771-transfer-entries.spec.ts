import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FinancialYearService } from '../../../src/modules/admin/services/financial-year.service';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';

describe('ES-771 transfer-entries needs a year code', () => {
  it('utilities: missing / non-number / zero year code is 400 and nothing is queried', async () => {
    const ds: any = { query: jest.fn(), createQueryRunner: jest.fn() };
    const svc = new UtilitiesService(ds, {} as any, {} as any);
    for (const bad of [undefined, null, 'abc', 0, -1, 1.5]) await expect(svc.transferEntriesForClosing(bad as any, 'u')).rejects.toThrow(BadRequestException);
    expect(ds.query).not.toHaveBeenCalled();
    expect(ds.createQueryRunner).not.toHaveBeenCalled();
  });
  it('utilities: an unknown year is 404, not a server error', async () => {
    const ds: any = { query: jest.fn().mockResolvedValue([]), createQueryRunner: jest.fn() };
    await expect(new UtilitiesService(ds, {} as any, {} as any).transferEntriesForClosing(99999, 'u')).rejects.toThrow(NotFoundException);
  });
  it('admin: missing year code is 400 before any lookup or transaction', async () => {
    const repo: any = { findOne: jest.fn() };
    const ds: any = { createQueryRunner: jest.fn() };
    const svc = new FinancialYearService(repo, ds);
    await expect(svc.initiateTransfer(undefined as any, 'u')).rejects.toThrow(BadRequestException);
    expect(repo.findOne).not.toHaveBeenCalled();
    expect(ds.createQueryRunner).not.toHaveBeenCalled();
  });
});
