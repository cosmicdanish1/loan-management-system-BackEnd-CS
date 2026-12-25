import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { StaffPhone } from '../../../src/modules/auth/staff-phone';
import { StaffAlsoRightGuard } from '../../../src/modules/staff-app/staff-also-right.guard';
import { StaffDeskService, wholeNumber } from '../../../src/modules/staff-app/staff-desk.service';

const phone: StaffPhone = { id: 3, userId: 7, username: 'bob', name: 'My phone' };

describe('renewing on weak Wi-Fi (ES-1268)', () => {
  const config = { get: (k: string, d?: unknown) => ({ JWT_SECRET: 's1', JWT_REFRESH_SECRET: 's2', JWT_EXPIRES_IN: '1h', JWT_REFRESH_EXPIRES_IN: '7d' } as any)[k] ?? d } as any;
  const um = { userid: 7, susername: 'bob', enableDisable: 'E', userLevel: { userlevel: 'CLERK' }, userlevelid: 5 };

  /** A revoked_tokens table with a clock that can be moved on. */
  function build() {
    let now = 0;
    const revoked = new Map<string, number>();
    const query = async (sql: string, args: any[] = []) => {
      if (sql.startsWith('INSERT INTO revoked_tokens') || sql.includes('INSERT INTO revoked_tokens')) {
        if (!revoked.has(args[0])) revoked.set(args[0], now);
        return [];
      }
      if (sql.includes('revoked_at >')) return revoked.has(args[0]) && now - revoked.get(args[0])! < args[1] ? [1] : [];
      if (sql.includes('FROM revoked_tokens')) return args[0].filter((h: string) => revoked.has(h)).map((h: string) => ({ token_hash: h }));
      return [];
    };
    const auth: any = Object.create(AuthService.prototype);
    Object.assign(auth, { userMasterRepository: { query, findOne: async () => um }, jwtService: new JwtService({ secret: 's1' }), configService: config, logger: { debug() {}, error() {}, warn() {} } });
    const start = (p?: StaffPhone) => auth.generateTokens({ id: 7, username: 'bob', role: 'clerk' }, undefined, p, p ? Math.floor(Date.now() / 1000) : undefined);
    const renew = (refreshToken: string, p?: StaffPhone) => auth.refreshToken({ refreshToken }, p);
    return { start, renew, pass: (seconds: number) => { now += seconds; } };
  }

  it('a phone may send the same token again shortly after', async () => {
    const { start, renew, pass } = build();
    const first = await start(phone);
    await renew(first.refreshToken, phone);
    pass(30);
    const again = await renew(first.refreshToken, phone);
    await expect(renew(again.refreshToken, phone)).resolves.toBeDefined();
  });

  it('later than that the whole session ends, as before', async () => {
    const { start, renew, pass } = build();
    const first = await start(phone);
    const next = await renew(first.refreshToken, phone);
    pass(121);
    await expect(renew(first.refreshToken, phone)).rejects.toThrow('Invalid refresh token');
    await expect(renew(next.refreshToken, phone)).rejects.toThrow('Invalid refresh token');
  });

  it('the desktop gets no grace', async () => {
    const { start, renew } = build();
    const first = await start();
    await renew(first.refreshToken);
    await expect(renew(first.refreshToken)).rejects.toThrow('Invalid refresh token');
  });
});

describe('Society Desk pages (ES-1273 to 1278)', () => {
  const desk = (parts: Record<string, any> = {}) => new StaffDeskService(
    parts.db, parts.eligibility, parts.saakh, parts.ledgers, parts.statuses, parts.notices, parts.alerts, parts.insurance, parts.summary,
  );

  it('takes only whole numbers in range', () => {
    expect(wholeNumber(undefined, 'days', 15, 1, 366)).toBe(15);
    expect(wholeNumber('30', 'days', 15, 1, 366)).toBe(30);
    for (const bad of ['0', '367', '1.5', '-1', 'x', ['1', '2']]) expect(() => wholeNumber(bad, 'days', 15, 1, 366)).toThrow(BadRequestException);
  });

  it('refuses an unknown or badly written member number', async () => {
    const s = desk({ db: { query: async () => [] } });
    await expect(s.memberNo('1;drop')).rejects.toThrow(BadRequestException);
    await expect(s.memberNo('123')).rejects.toThrow(NotFoundException);
  });

  it('statement: real dates, at most 12 months, oldest first', async () => {
    const getMemberDetailLedgerReport = jest.fn(async () => ({
      entries: [
        { date: new Date('2026-08-05T00:00:00+05:30'), accountHead: 'B', voucherNo: 2, particulars: null, debit: 0, credit: 5, code: 'B' },
        { date: new Date('2026-04-05T00:00:00+05:30'), accountHead: 'A', voucherNo: 'JV1', particulars: 'x', debit: 3, credit: 0, code: 'A' },
      ],
      totalDebits: 3, totalCredits: 5,
    }));
    const s = desk({ ledgers: { getMemberDetailLedgerReport } });
    for (const [from, to] of [['2026-02-30', '2026-03-01'], ['2025-01-01', '2026-06-01'], ['2026-06-01', '2026-05-01'], [undefined, '2026-05-01']]) {
      await expect(s.ledger('1', from, to)).rejects.toThrow(BadRequestException);
    }
    expect(getMemberDetailLedgerReport).not.toHaveBeenCalled();
    const answer = await s.ledger('1', '2026-04-01', '2027-03-31');
    expect(answer.entries.map((e) => [e.date, e.voucherNo, e.particulars])).toEqual([['2026-04-05', 'JV1', 'x'], ['2026-08-05', '2', '']]);
  });

  it('gives only the named fields of a desktop answer', async () => {
    const s = desk({
      alerts: { list: async () => ({ total: 1, rows: [{ id: 1, severity: 'error', title: 't', actionPath: '/x', read: true }] }) },
      statuses: { check: async () => ({ memberNo: '1', active: true, retired: false, rdBalance: 5000, warnings: [] }) },
    });
    expect(await s.alerts('bob', undefined)).toEqual({ total: 1, rows: [{ id: 1, severity: 'error', title: 't' }] });
    expect(await s.status('1')).toEqual({ memberNo: '1', active: true, retired: false });
  });

  it('a page also needs the right of its desktop window', async () => {
    let allowed: string[] | null = ['STAFF_MOBILE_APP'];
    const guard = new StaffAlsoRightGuard(
      { get: () => ['GROUP_INSURANCE'] } as any, { query: async () => [{ userlevelid: 5 }] } as any, { getAllowedActions: async () => allowed } as any,
    );
    const context: any = { getHandler: () => null, switchToHttp: () => ({ getRequest: () => ({ user: { id: 7 } }) }) };
    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    allowed = ['GROUP_INSURANCE'];
    await expect(guard.canActivate(context)).resolves.toBe(true);
    allowed = null; // administrators
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});
