import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { PhoneOwnerGuard, StaffPhone } from '../../../src/modules/auth/staff-phone';
import { JwtStrategy } from '../../../src/modules/auth/strategies/jwt.strategy';
import { MAX_WRONG_PER_ADDRESS, StaffPhoneService, WAIT_MS } from '../../../src/modules/staff-app/staff-phone.service';
import { createStaffPhoneCheck } from '../../../src/modules/staff-app/staff-port.gate';

const phone: StaffPhone = { id: 3, userId: 7, username: 'bob', name: 'My phone' };
const SECRET = 'a'.repeat(43);
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return `${e.getStatus()} ${e.getResponse().code ?? ''}`.trim(); } };

describe('approved phones (ES-1248)', () => {
  describe('check on the phone connection', () => {
    const run = (path: string, encrypted: boolean, identify = jest.fn().mockResolvedValue(phone)) =>
      new Promise<{ req: any; err: unknown; identify: jest.Mock }>((resolve) => {
        const req: any = { path, headers: { 'x-staff-phone': SECRET, 'x-app-version': '1.0.0' }, socket: { encrypted } };
        createStaffPhoneCheck('api/v1', identify)(req, {}, (err) => resolve({ req, err, identify }));
      });

    it.each(['/api/v1/auth/login', '/api/v1/auth/2fa/login/verify', '/api/v1/auth/refresh', '/api/v1/auth/logout', '/api/v1/staff-app/members/1', '/API/v1/staff-app//rules/', '/api/v1/staff-app/hello/x'])('asks for the phone on %s', async (path) => {
      const { req, identify } = await run(path, true);
      expect(identify).toHaveBeenCalledWith(SECRET, '1.0.0');
      expect(req.staffPhone).toBe(phone);
    });
    it.each(['/api/v1/staff-app/hello', '/api/v1/staff-app/pair'])('leaves %s open', async (path) => {
      expect((await run(path, true)).identify).not.toHaveBeenCalled();
    });
    it('does nothing on the desktop, also when the header is sent', async () => {
      const { req, identify } = await run('/api/v1/auth/login', false);
      expect(identify).not.toHaveBeenCalled();
      expect(req.staffPhone).toBeUndefined();
    });
    it('passes the refusal on', async () => {
      const no = new Error('no');
      const { req, err } = await run('/api/v1/auth/login', true, jest.fn().mockRejectedValue(no));
      expect(err).toBe(no);
      expect(req.staffPhone).toBeUndefined();
    });
  });

  describe('who the phone is', () => {
    const svc = (query: jest.Mock) => {
      const s = new StaffPhoneService({ query } as any, { get: () => 'key' } as any, {} as any);
      jest.spyOn((s as any).logger, 'error').mockImplementation(() => undefined);
      return s;
    };
    const row = { id: 3, user_id: 7, name: 'My phone', susername: 'bob', blocked_at: null, stale: false };
    it('approved, unknown, blocked', async () => {
      await expect(svc(jest.fn().mockResolvedValue([row])).identify(SECRET, '1.0.0')).resolves.toEqual(phone);
      expect(await codeOf(svc(jest.fn().mockResolvedValue([])).identify(SECRET, '1.0.0'))).toBe('403 PHONE_NOT_APPROVED');
      expect(await codeOf(svc(jest.fn().mockResolvedValue([{ ...row, blocked_at: new Date() }])).identify(SECRET, '1.0.0'))).toBe('403 PHONE_BLOCKED');
    });
    it('a missing or odd secret never reaches the database', async () => {
      const query = jest.fn();
      for (const s of [undefined, '', 'x', ['a'], `${SECRET}'`]) expect(await codeOf(svc(query).identify(s, '1'))).toBe('403 PHONE_NOT_APPROVED');
      expect(query).not.toHaveBeenCalled();
    });
    it('a database problem is not "not approved", or phones would forget their approval', async () => {
      expect(await codeOf(svc(jest.fn().mockRejectedValue(new Error('down'))).identify(SECRET, '1'))).toBe('503');
    });
    it('wrong codes from one address: 5, then wait 15 minutes; other addresses are not held up; also when sent together', async () => {
      const s = svc(jest.fn().mockResolvedValue([]));
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const tries = await Promise.all(Array.from({ length: 8 }, () => codeOf(s.pair('WRONG234', 'p', '1', 'a'))));
      expect(tries.filter((t) => t === '400 PAIR_CODE_INVALID')).toHaveLength(MAX_WRONG_PER_ADDRESS);
      expect(tries.filter((t) => t === '429 TOO_MANY_REQUESTS')).toHaveLength(3);
      expect(await codeOf(s.pair('WRONG234', 'p', '1', 'b'))).toBe('400 PAIR_CODE_INVALID');
      now.mockReturnValue(1_000_000 + WAIT_MS + 1);
      expect(await codeOf(s.pair('WRONG234', 'p', '1', 'a'))).toBe('400 PAIR_CODE_INVALID');
      now.mockRestore();
    });
  });

  it('a phone cannot be used to try other people\'s passwords', () => {
    const can = (username: unknown, staffPhone?: StaffPhone) => () => new PhoneOwnerGuard().canActivate({ switchToHttp: () => ({ getRequest: () => ({ body: { username }, staffPhone }) }) } as any);
    expect(can(' BOB ', phone)()).toBe(true);
    expect(can('admin', phone)).toThrow(UnauthorizedException);
    expect(can('admin')()).toBe(true);
  });

  describe('a session stays where it was started', () => {
    const config = { get: (k: string, d?: unknown) => ({ JWT_SECRET: 's1', JWT_REFRESH_SECRET: 's2', JWT_EXPIRES_IN: '1h', JWT_REFRESH_EXPIRES_IN: '7d' } as any)[k] ?? d } as any;
    const um = { userid: 7, susername: 'bob', enableDisable: 'E', userLevel: { userlevel: 'CLERK' }, userlevelid: 5 };
    const users = { query: async () => [], findOne: async () => um } as any;
    const jwt = new JwtService({ secret: 's1' });
    const auth: any = Object.create(AuthService.prototype);
    Object.assign(auth, { userMasterRepository: users, jwtService: jwt, configService: config, logger: { debug() {}, error() {}, warn() {} } });
    const strategy = new JwtStrategy(users, config);
    const start = (p?: StaffPhone) => auth.generateTokens({ id: 7, username: 'bob', role: 'clerk' }, undefined, p);
    const use = (token: string, p?: StaffPhone) => strategy.validate({ headers: {}, staffPhone: p }, jwt.decode(token) as any);
    const other = { ...phone, id: 4 };

    it('phone session: works on that phone only, not on the desktop or another phone, and cannot be renewed there', async () => {
      const t = await start(phone);
      await expect(use(t.accessToken, phone)).resolves.toMatchObject({ id: 7 });
      for (const place of [undefined, other]) {
        await expect(use(t.accessToken, place)).rejects.toThrow(UnauthorizedException);
        await expect(auth.refreshToken({ refreshToken: t.refreshToken }, place)).rejects.toThrow(UnauthorizedException);
      }
      const next = await auth.refreshToken({ refreshToken: t.refreshToken }, phone);
      await expect(use(next.accessToken, undefined)).rejects.toThrow(UnauthorizedException);
      await expect(use(next.accessToken, phone)).resolves.toBeDefined();
    });
    it('desktop session: unchanged on the desktop, refused on a phone', async () => {
      const t = await start();
      expect(jwt.decode(t.accessToken)).not.toHaveProperty('phone');
      await expect(use(t.accessToken)).resolves.toBeDefined();
      await expect(auth.refreshToken({ refreshToken: t.refreshToken })).resolves.toBeDefined();
      await expect(use(t.accessToken, phone)).rejects.toThrow(UnauthorizedException);
    });
    it('a two-step sign-in of somebody else cannot be finished on this phone', async () => {
      await expect(auth.completeTwoFaLogin(8, phone)).rejects.toThrow(UnauthorizedException);
    });
  });
});
