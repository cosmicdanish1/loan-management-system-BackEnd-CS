import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MemberAdminService } from '../../../src/modules/admin/services/member-admin.service';

// ES-761: the lookup reads member_master (where real members live), not the unrelated bankmas table.
describe('MemberAdminService.findInMaster', () => {
  const make = (rows: any[]) => {
    const query = jest.fn(async (..._args: any[]) => rows);
    return { service: new MemberAdminService({ manager: { query } } as any), query };
  };

  it('finds a member by number in member_master and keeps the old field names', async () => {
    const { service, query } = make([{ mbno: '610000040', name: 'A B C', officeno: ' 12 ', phoneno: '999', email: 'a@b.c' }]);
    await expect(service.findInMaster('610000040')).resolves.toEqual({ memberNo: 610000040, name: 'A B C', officeId: '12', mobileNo: '999', email: 'a@b.c' });
    expect(query.mock.calls[0][0]).toContain('FROM member_master');
    expect(query.mock.calls[0][1]).toEqual(['610000040']);
  });

  it('answers 404 for an unknown member and 400 for a non-number, without touching the database', async () => {
    const { service, query } = make([]);
    await expect(service.findInMaster('1')).rejects.toBeInstanceOf(NotFoundException);
    query.mockClear();
    await expect(service.findInMaster('12; DROP')).rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('gives null for missing office, phone and email', async () => {
    const { service } = make([{ mbno: 5, name: '', officeno: null, phoneno: null, email: null }]);
    await expect(service.findInMaster(5)).resolves.toMatchObject({ officeId: null, mobileNo: null, email: null });
  });
});
