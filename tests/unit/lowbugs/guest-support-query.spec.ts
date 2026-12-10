import { HttpException } from '@nestjs/common';
import { GUEST_HOURLY_CAP, SupportQueryService } from '../../../src/modules/support/services/support-query.service';

function build(opts: { existing?: any; recent?: number } = {}) {
  const saved: any[] = [];
  const repo: any = {
    findOne: jest.fn(async ({ where }: any) => (opts.existing && where.route === opts.existing.route ? opts.existing : saved.find((r) => r.id === where.id) ?? null)),
    count: jest.fn(async () => opts.recent ?? 0),
    create: (x: any) => ({ createdAt: new Date(), status: 'OPEN', ...x }),
    save: jest.fn(async (x: any) => { const row = { id: 7, ...x }; saved.push(row); return row; }),
    update: jest.fn(async () => undefined),
  };
  const svc = new SupportQueryService(repo, { isConfigured: () => false } as any, { isConfigured: () => false } as any,
    { flag: () => false, isEnabled: () => false } as any, { send: jest.fn() } as any);
  return { svc, repo, saved };
}

const dto: any = {
  clientRef: 'abc12345-uuid', reporterName: ' Ravi ', contact: '9999999999', situation: 'LICENSE',
  subject: 'License expired screen', description: 'App shows License Expired', priority: 'HIGH',
};

describe('SupportQueryService.createGuest (support from the login page / locked license)', () => {
  it('saves a GUEST ticket that carries the person and contact in the text', async () => {
    const { svc, saved } = build();
    const { query, duplicate } = await svc.createGuest(dto, '10.0.0.5');
    expect(duplicate).toBe(false);
    expect(query.reporterRole).toBe('GUEST');
    expect(query.reporterUsername).toBe('Guest: Ravi');
    expect(query.route).toBe('guest:abc12345-uuid');
    expect(query.description).toContain('Contact: 9999999999');
    expect(query.description).toContain('license problem');
    expect(query.screenshotPath).toBeNull();
    expect(saved).toHaveLength(1);
  });

  it('the same clientRef never makes a second ticket (queued retry / lost answer)', async () => {
    const existing = { id: 3, route: 'guest:abc12345-uuid', status: 'OPEN', createdAt: new Date() };
    const { svc, repo } = build({ existing });
    const out = await svc.createGuest(dto, '10.0.0.5');
    expect(out.duplicate).toBe(true);
    expect(out.query.id).toBe(3);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('refuses with 429 once the hourly cap is reached', async () => {
    const { svc, repo } = build({ recent: GUEST_HOURLY_CAP });
    await expect(svc.createGuest(dto, '10.0.0.5')).rejects.toBeInstanceOf(HttpException);
    expect(repo.save).not.toHaveBeenCalled();
  });
});
