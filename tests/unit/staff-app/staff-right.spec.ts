import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory, Reflector } from '@nestjs/core';
import { matchWindows } from '../../../src/modules/ai-chat/tools/window-tools';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { MenuRightGuard, REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT, MENU_ACTION_MAP } from '../../../src/modules/auth/menu-action-map';
import { StaffAppModule } from '../../../src/modules/staff-app/staff-app.module';
import { StaffPage } from '../../../src/modules/staff-app/staff-page.decorator';

const RIGHT = 252;
const LOAN_APPLICATION = 2;
const SOCIETY_CALCULATOR = 244;
/** The only pages a phone may open before anyone signs in. */
const OPEN_PAGES = ['staff-app/hello', 'staff-app/pair'];
const isStaffApp = (c: any) => /^staff-app(\/|$)/.test(String(Reflect.getMetadata('path', c)));

function unprotectedPages(controllers: any[]): string[] {
  return controllers.filter(isStaffApp).flatMap((c) => Object.getOwnPropertyNames(c.prototype)
    .filter((name) => name !== 'constructor' && Reflect.hasMetadata('path', c.prototype[name]))
    .filter((name) => !(Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, c.prototype[name]) ?? []).includes('STAFF_MOBILE_APP'))
    .map((name) => `${Reflect.getMetadata('path', c)}/${Reflect.getMetadata('path', c.prototype[name])}`))
    .filter((page) => !OPEN_PAGES.includes(page));
}

describe('"Staff Mobile App" right (ES-1249)', () => {
  const state = { level: 5, own: [] as number[], ownSet: false, defaults: [] as number[] };
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    const auth = Object.create(AuthService.prototype);
    auth.userRightsRepository = { find: async () => state.own.map((menuid) => ({ menuid })) };
    auth.defaultRightsRepository = { find: async () => state.defaults.map((menuid) => ({ menuid })) };
    auth.userMasterRepository = { query: async () => [{ own_rights_set: state.ownSet }] };
    const db: any = { query: async () => [{ userlevelid: state.level }] };

    @Controller('staff-app')
    class PagesController {
      @StaffPage() @Get('member') member() { return { ok: true }; }
    }
    @Module({
      controllers: [PagesController],
      providers: [{ provide: APP_GUARD, useFactory: (r: Reflector) => new MenuRightGuard(r, db, auth), inject: [Reflector] }],
    })
    class TestModule {}
    app = await NestFactory.create(TestModule, { logger: false });
    app.use((req: any, _res: any, next: () => void) => { req.user = { id: 7 }; next(); });
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/staff-app/member`;
  });
  afterAll(() => app.close());

  const open = async (now: Partial<typeof state>) => {
    Object.assign(state, { level: 5, own: [], ownSet: false, defaults: [] }, now);
    const res = await fetch(url);
    return { status: res.status, body: (await res.json()) as any };
  };

  it('is one entry, not used by any other window', () => {
    expect(MENU_ACTION_MAP.filter((m) => m.menuid === RIGHT || m.action === 'STAFF_MOBILE_APP'))
      .toEqual([{ action: 'STAFF_MOBILE_APP', menuid: RIGHT, title: 'Staff Mobile App' }]);
  });

  it('refuses a user without it, with a clear reason, whatever windows they have', async () => {
    const res = await open({ own: [LOAN_APPLICATION, SOCIETY_CALCULATOR] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MENU_RIGHT_REQUIRED');
    expect(res.body.message).toMatch(/does not have the right/);
  });

  it('is enough by itself, from the level or from the person', async () => {
    expect((await open({ defaults: [RIGHT] })).status).toBe(200);
    expect((await open({ own: [RIGHT] })).status).toBe(200);
  });

  it('taking it away stops the very next request, also when the level still has it', async () => {
    expect((await open({ own: [RIGHT] })).status).toBe(200);
    expect((await open({ own: [], ownSet: true, defaults: [RIGHT] })).status).toBe(403);
  });

  it.each([0, 1])('administrator level %i does not need it', async (level) => {
    expect((await open({ level })).status).toBe(200);
  });

  it('gives nothing on the desktop: no member look-ups, and Kova AI does not offer to open it', () => {
    expect(ANY_WINDOW_RIGHT).not.toContain('STAFF_MOBILE_APP');
    expect(matchWindows('staff mobile app', null).map((w) => w.action)).not.toContain('STAFF_MOBILE_APP');
  });

  it('every /staff-app page asks for it, except hello and pair', () => {
    const controllers: any[] = Reflect.getMetadata('controllers', StaffAppModule);
    expect(controllers.some(isStaffApp)).toBe(true);
    expect(unprotectedPages(controllers)).toEqual([]);
  });

  it('that check notices a page someone forgot to protect, also when the right is on the class', () => {
    @StaffPage() @Controller('staff-app/reports')
    class Forgotten { @Get('hello') hello() { return 1; } @Get('loans') loans() { return 1; } @StaffPage() @Get('rd') rd() { return 1; } }
    expect(unprotectedPages([Forgotten])).toEqual(['staff-app/reports/hello', 'staff-app/reports/loans']);
  });
});
