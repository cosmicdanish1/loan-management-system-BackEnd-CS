import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { StaffPhone } from '../../../src/modules/auth/staff-phone';
import { TwoFaService } from '../../../src/modules/auth/twofa/twofa.service';

const DAY = 86_400;
const phone: StaffPhone = { id: 3, userId: 7, username: 'bob', name: 'My phone' };

function build(settings: Record<string, unknown> = {}) {
  const all: any = { JWT_SECRET: 's1', JWT_REFRESH_SECRET: 's2', JWT_EXPIRES_IN: '12h', JWT_REFRESH_EXPIRES_IN: '7d', SUPER_ADMIN_PASSWORD: 'Emergency#1', ...settings };
  const config = { get: (k: string, d?: unknown) => all[k] ?? d } as any;
  const um: any = { userid: 7, susername: 'bob', enableDisable: 'E', userLevel: { userlevel: 'CLERK' }, userlevelid: 5, loginStatus: 'Y', validatePassword: async (p: string, emergency?: string) => p === 'own' || (!!emergency && p === emergency) };
  const users: any = { query: jest.fn(async () => []), findOne: jest.fn(async () => um), save: jest.fn(), createQueryBuilder: undefined, find: jest.fn(async () => [um]) };
  const logins: any = { find: jest.fn(async () => []), create: (x: any) => x, save: jest.fn(), manager: { query: async () => [] } };
  const info: any = { findOne: jest.fn(async () => null), create: (x: any) => x, save: jest.fn() };
  const auth: any = Object.create(AuthService.prototype);
  Object.assign(auth, { userMasterRepository: users, loginTimeRepository: logins, userInfoRepository: info, jwtService: new JwtService({ secret: 's1' }), configService: config, logger: { debug() {}, error() {}, warn() {}, log() {} } });
  return { auth, um, users, logins, info };
}
const life = (token: string) => { const p: any = new JwtService({}).decode(token); return { ...p, seconds: p.exp - p.iat }; };
const start = (auth: any, since?: number) => auth.generateTokens({ id: 7, username: 'bob', role: 'clerk' }, undefined, phone, since);

describe('sign-in rules for phones (ES-1250)', () => {
  const now = () => Math.floor(Date.now() / 1000);

  it('7 days unused, also when the desktop is allowed longer; a shorter desktop setting counts too', async () => {
    expect(life((await start(build({ JWT_REFRESH_EXPIRES_IN: '90d' }).auth)).refreshToken).seconds).toBe(7 * DAY);
    expect(life((await start(build({ JWT_REFRESH_EXPIRES_IN: '2d' }).auth)).refreshToken).seconds).toBe(2 * DAY);
  });
  it('30 days at most: renewing keeps the first day, and nothing outlives day 30', async () => {
    const { auth } = build();
    const since = now() - 30 * DAY + 600;
    const next = await auth.refreshToken({ refreshToken: (await start(auth, since)).refreshToken }, phone);
    for (const t of [next.accessToken, next.refreshToken]) {
      expect(life(t).since).toBe(since);
      expect(life(t).seconds).toBeLessThanOrEqual(600);
    }
  });
  it('after 30 days, or without a start, the password is needed', async () => {
    const { auth } = build();
    for (const since of [now() - 31 * DAY, undefined]) {
      const token = new JwtService({}).sign({ sub: 7, phone: 3, since, sid: 'x' }, { secret: 's2', expiresIn: 60 });
      await expect(auth.refreshToken({ refreshToken: token }, phone)).rejects.toThrow(UnauthorizedException);
    }
  });
  it('desktop sessions are not changed', async () => {
    const t = await build({ JWT_REFRESH_EXPIRES_IN: '90d' }).auth.generateTokens({ id: 7, username: 'bob', role: 'clerk' });
    expect(life(t.refreshToken).seconds).toBe(90 * DAY);
    expect(life(t.refreshToken)).not.toHaveProperty('since');
  });

  it('the emergency password works on the desktop only', async () => {
    const { auth } = build();
    auth.getAllowedActions = async () => [];
    expect(await auth.validateUser('bob', 'Emergency#1')).toBeTruthy();
    expect(await auth.validateUser('bob', 'Emergency#1', phone)).toBeNull();
    expect(await auth.validateUser('bob', 'own', phone)).toBeTruthy();
  });
  it('a two-step sign-in is finished where it was started', () => {
    const svc: any = Object.create(TwoFaService.prototype);
    Object.assign(svc, { jwt: new JwtService({ secret: 's1' }), config: { get: () => 's1' } });
    expect(svc.readChallenge(svc.signChallenge(7, 'verify', 3), 'verify', 3)).toBe(7);
    expect(svc.readChallenge(svc.signChallenge(7, 'verify'), 'verify')).toBe(7);
    for (const [from, to] of [[undefined, 3], [3, undefined], [3, 4]]) {
      expect(() => svc.readChallenge(svc.signChallenge(7, 'verify', from), 'verify', to)).toThrow(UnauthorizedException);
    }
  });

  it('a phone sign-in is recorded with the phone, and does not mark the person as on the desktop', async () => {
    const { auth, um, users, logins, info } = build();
    um.loginStatus = 'N';
    await auth.recordLoginSession(um, phone);
    expect(logins.save).toHaveBeenCalledWith(expect.objectContaining({ userid: 7, phoneId: 3, phoneName: 'My phone', logoutTime: '' }));
    expect(um.loginStatus).toBe('N');
    expect(users.save).not.toHaveBeenCalled();
    expect(info.save).not.toHaveBeenCalled();
  });
  it('signing out on the phone closes the phone\'s entry only; the desktop closes only the desktop\'s', async () => {
    const { auth, um, logins } = build();
    await auth.logout(7, undefined, phone);
    expect(logins.find.mock.calls[0][0].where).toMatchObject({ userid: 7, phoneId: 3 });
    expect(um.loginStatus).toBe('Y');
    await auth.logout(7);
    expect(logins.find.mock.calls[1][0].where.phoneId).toMatchObject({ _type: 'isNull' });
    expect(um.loginStatus).toBe('N');
  });
});
