import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CastCategoryService } from '../../../src/modules/admin/services/cast-category.service';
import { OfficeService } from '../../../src/modules/admin/services/office.service';
import { WingService } from '../../../src/modules/admin/services/wing.service';

describe('ES-764 empty update is a 400, not a silent success', () => {
  it('cast category: {} is 400 and nothing is read or saved', async () => {
    const repo: any = { findOne: jest.fn(), save: jest.fn() };
    await expect(new CastCategoryService(repo).update(1, {} as any)).rejects.toThrow(BadRequestException);
    expect(repo.findOne).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('cast category: a name still updates', async () => {
    const row = { id: 1, name: 'A' };
    const repo: any = { findOne: jest.fn().mockResolvedValue(row), save: jest.fn(async (x) => x) };
    await expect(new CastCategoryService(repo).update(1, { name: 'B' } as any)).resolves.toMatchObject({ name: 'B' });
  });
  it('cast category: delete of an unknown id is 404', async () => {
    const repo: any = { findOne: jest.fn().mockResolvedValue(null), delete: jest.fn().mockResolvedValue({ affected: 0 }) };
    await expect(new CastCategoryService(repo).remove(9)).rejects.toThrow(NotFoundException);
  });
  it('office: {} is 400 before any transaction starts', async () => {
    const ds: any = { createQueryRunner: jest.fn() };
    await expect(new OfficeService({} as any, ds).update(1, {} as any)).rejects.toThrow(BadRequestException);
    expect(ds.createQueryRunner).not.toHaveBeenCalled();
  });
  it('wing: {} is 400 and nothing is read', async () => {
    const repo: any = { findOne: jest.fn(), save: jest.fn() };
    await expect(new WingService(repo, {} as any).update('1', {} as any)).rejects.toThrow(BadRequestException);
    expect(repo.findOne).not.toHaveBeenCalled();
  });
});
