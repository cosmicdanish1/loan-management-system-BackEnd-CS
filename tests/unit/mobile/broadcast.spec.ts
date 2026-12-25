import { BadRequestException } from '@nestjs/common';
import { BROADCAST_ID_BASE, BroadcastService } from '../../../src/modules/mobile/admin/broadcast.service';

function build(sentToday = 0, members = 3, unknown: any[] = []) {
  const ds = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('mobile_setting')) return [{ key: 'office_open', value: '10:00' }, { key: 'office_close', value: '18:00' }, { key: 'office_days', value: '1,2,3,4,5,6' }];
      if (sql.includes("interval '24 hours'")) return [{ n: sentToday }];
      if (sql.includes('FILTER')) return [{ members, withApp: 1 }];
      if (sql.includes('unnest($1::numeric[])')) return unknown;
      if (sql.startsWith('INSERT INTO mobile_broadcast (')) return [{ id: 7, publishAt: new Date() }];
      if (sql.includes('FROM mobile_broadcast b JOIN')) return [{ id: 7, title: 't', message: 'm', type: 'info', created_at: new Date() }];
      return [];
    }),
  };
  return { svc: new BroadcastService(ds as any, { get: () => 5 } as any), ds };
}
const msg = { audience: 'ALL' as const, title: 'Hello', message: 'Office closed on Monday' };
const inserted = (ds: any) => ds.query.mock.calls.some(([sql]: [string]) => sql.startsWith('INSERT INTO mobile_broadcast ('));

describe('broadcasts (ES-240)', () => {
  it('sends to the chosen members', async () => {
    await expect(build().svc.send(msg, 'staff')).resolves.toMatchObject({ id: 7, members: 3 });
  });
  it('refuses past the daily limit, an empty audience and an unknown member number', async () => {
    for (const [b, input] of [[build(5), msg], [build(0, 0), msg], [build(0, 1, [{ mbno: '9' }]), { ...msg, audience: 'LIST' as const, mbnos: ['9'] }]] as Array<[ReturnType<typeof build>, any]>) {
      await expect(b.svc.send(input, 'staff')).rejects.toBeInstanceOf(BadRequestException);
      expect(inserted(b.ds)).toBe(false);
    }
  });
  it('needs the wing, office or list that goes with the choice', async () => {
    for (const bad of [{ audience: 'WING' as const }, { audience: 'OFFICE' as const }, { audience: 'LIST' as const, mbnos: ['12a'] }]) {
      await expect(build().svc.preview(bad)).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it('schedules only inside office hours and in the future', async () => {
    // 2030-01-07 is a Monday; office times are India time
    await expect(build().svc.send({ ...msg, publishAt: '2030-01-07T11:00:00+05:30' }, 's')).resolves.toBeDefined();
    for (const publishAt of ['2030-01-07T22:00:00+05:30', '2030-01-06T11:00:00+05:30', '2020-01-06T11:00:00+05:30']) {
      await expect(build().svc.send({ ...msg, publishAt }, 's')).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it('gives the member ids that cannot clash with notices, and records that they were seen', async () => {
    const { svc, ds } = build();
    expect((await svc.forMember('1'))[0].id).toBe(BROADCAST_ID_BASE + 7);
    expect(ds.query.mock.calls.some(([sql]) => sql.includes('mobile_broadcast_seen'))).toBe(true);
  });
});
