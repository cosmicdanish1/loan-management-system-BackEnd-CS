import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { parseTrendDays } from '../../../src/modules/notice/controllers/dashboard-summary.controller';
import { AnalyticsTrackingService } from '../../../src/modules/analytics/services/analytics-tracking.service';
import { AnalyticsTrackingController } from '../../../src/modules/analytics/controllers/analytics-tracking.controller';
import { DayEndController } from '../../../src/modules/admin/controllers/day-end.controller';
import { GroupInsuranceService } from '../../../src/modules/group-insurance/group-insurance.service';

describe('ES-798 cash-trend days', () => {
  it('uses 7 when days is not sent', () => {
    expect(parseTrendDays(undefined)).toBe(7);
    expect(parseTrendDays('')).toBe(7);
  });
  it('accepts whole numbers 1 to 31', () => {
    expect(parseTrendDays('1')).toBe(1);
    expect(parseTrendDays('31')).toBe(31);
    expect(parseTrendDays(' 14 ')).toBe(14);
  });
  it.each(['abc', '0', '-3', '2.9', '32', '1000', '1e1', '7days'])('refuses %p with a 400', (v) => {
    expect(() => parseTrendDays(v)).toThrow(BadRequestException);
  });
});

describe('ES-916 analytics identity comes from the token', () => {
  const repo = () => ({
    create: jest.fn((e: any) => ({ ...e })),
    save: jest.fn(async (e: any) => ({ id: 1, ...e })),
    findOne: jest.fn(async () => null),
    find: jest.fn(async () => [{ config_key: 'analytics_enabled', config_value: 'true' }, { config_key: 'tracking_level', config_value: 'standard' }]),
    update: jest.fn(),
  });
  const build = () => {
    const sessions = repo();
    const svc = new AnalyticsTrackingService(sessions as any, repo() as any, repo() as any, repo() as any, repo() as any);
    (svc as any).isAnalyticsEnabled = true;
    return { svc, sessions };
  };

  it('stores the signed-in user, not the user_id / username / role posted in the body', async () => {
    const { svc, sessions } = build();
    await svc.trackSession(
      { session_id: 's1', user_id: 99999, username: 'zz_hunt_forged', user_role: 'administrator' } as any,
      { id: 7, username: 'clerk1', role: 'clerk' },
    );
    expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ session_id: 's1', user_id: 7, username: 'clerk1', user_role: 'clerk' }));
  });

  it('refuses a session id that belongs to another user', async () => {
    const { svc, sessions } = build();
    sessions.findOne.mockResolvedValue({ session_id: 's1', username: 'someone-else' } as any);
    await expect(svc.assertOwnsSession('s1', 'clerk1')).rejects.toThrow(ForbiddenException);
  });

  it('allows the owner, and an unknown session', async () => {
    const { svc, sessions } = build();
    sessions.findOne.mockResolvedValue({ session_id: 's1', username: 'clerk1' } as any);
    await expect(svc.assertOwnsSession('s1', 'clerk1')).resolves.toBeUndefined();
    sessions.findOne.mockResolvedValue(null);
    await expect(svc.assertOwnsSession('s2', 'clerk1')).resolves.toBeUndefined();
  });

  it('the controller passes req.user to trackSession and checks ownership before end / page / feature / error posts', async () => {
    const service: any = {
      trackSession: jest.fn(async () => ({ success: true, session_id: 's1' })),
      assertOwnsSession: jest.fn(async () => undefined),
      endSession: jest.fn(async () => ({ success: true })),
      trackPageVisit: jest.fn(async () => ({ success: true })),
      endPageVisit: jest.fn(async () => ({ success: true })),
      trackFeatureUsage: jest.fn(async () => ({ success: true })),
      trackError: jest.fn(async () => ({ success: true })),
    };
    const c = new AnalyticsTrackingController(service);
    const req = { user: { id: 7, username: 'clerk1', role: 'clerk' } };
    await c.startSession({ session_id: 's1' } as any, req);
    expect(service.trackSession).toHaveBeenCalledWith({ session_id: 's1' }, req.user);
    await c.endSession({ session_id: 's1' } as any, req);
    await c.trackPageVisit({ session_id: 's1' } as any, req);
    await c.endPageVisit({ session_id: 's1' } as any, req);
    await c.trackFeatureUsage({ session_id: 's1' } as any, req);
    await c.trackError({ session_id: 's1' } as any, req);
    expect(service.assertOwnsSession).toHaveBeenCalledTimes(5);
    expect(service.assertOwnsSession).toHaveBeenCalledWith('s1', 'clerk1');
  });

  it('a foreign session id makes the controller answer 403, not success', async () => {
    const service: any = { assertOwnsSession: jest.fn(async () => { throw new ForbiddenException('x'); }), endSession: jest.fn() };
    const c = new AnalyticsTrackingController(service);
    await expect(c.endSession({ session_id: 's1' } as any, { user: { username: 'a' } })).rejects.toThrow(ForbiddenException);
    expect(service.endSession).not.toHaveBeenCalled();
  });
});

describe('ES-916 day-end processes paging', () => {
  const make = () => {
    const c: any = Object.create(DayEndController.prototype);
    c.dayEndService = { getDayEndProcesses: jest.fn(async () => ({ items: [] })) };
    return c as any;
  };
  it('passes good paging through', async () => {
    const c = make();
    await c.getDayEndProcesses(2, 50);
    expect(c.dayEndService.getDayEndProcesses).toHaveBeenCalledWith(2, 50);
  });
  it.each([[0, 10], [-3, 10], [1, 0], [1, -5], [1, 100000], [1, 101]])('refuses page=%p limit=%p with a 400', async (page, limit) => {
    const c = make();
    await expect(c.getDayEndProcesses(page, limit)).rejects.toThrow(BadRequestException);
    expect(c.dayEndService.getDayEndProcesses).not.toHaveBeenCalled();
  });
  it('allows limit 100 exactly', async () => {
    const c = make();
    await c.getDayEndProcesses(1, 100);
    expect(c.dayEndService.getDayEndProcesses).toHaveBeenCalledWith(1, 100);
  });
});

describe('ES-1008 group insurance lump sum', () => {
  const svc: any = Object.create(GroupInsuranceService.prototype);
  const run = (lumpSum: any) => svc.validate({ yearcode: 1, lumpSum });
  it('accepts a normal premium, with up to 2 decimals', () => {
    expect(() => run(1)).not.toThrow();
    expect(() => run(125000)).not.toThrow();
    expect(() => run(1234.56)).not.toThrow();
  });
  it.each([0.01, 0.99, 0, -5, NaN, 'abc', 2e9])('refuses %p', (v) => {
    expect(() => run(v)).toThrow(BadRequestException);
  });
  it('refuses more than 2 decimals', () => {
    expect(() => run(1000.005)).toThrow(BadRequestException);
  });
});
