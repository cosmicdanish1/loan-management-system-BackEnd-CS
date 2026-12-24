import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { MENU_ACTION_MAP } from '../../../src/modules/auth/menu-action-map';
import { StaffAppModule } from '../../../src/modules/staff-app/staff-app.module';

describe('"Staff Phones" window (ES-1253)', () => {
  const pages = (Reflect.getMetadata('controllers', StaffAppModule) as any[])
    .filter((c) => /^staff-phones(\/|$)/.test(String(Reflect.getMetadata('path', c))))
    .flatMap((c) => Object.getOwnPropertyNames(c.prototype)
      .filter((name) => name !== 'constructor' && Reflect.hasMetadata('path', c.prototype[name]))
      .map((name) => [`${Reflect.getMetadata('path', c)} ${name}`, c, c.prototype[name]] as const));

  it('finds the pages', () => expect(pages.length).toBeGreaterThanOrEqual(8));
  it.each(pages)('%s needs a sign-in and exactly the window right', (_name, controller, handler) => {
    expect(Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, handler)).toEqual(['STAFF_PHONES']);
    const guards = [...(Reflect.getMetadata('__guards__', controller) ?? []), ...(Reflect.getMetadata('__guards__', handler) ?? [])];
    expect(guards.map((g: any) => g.name)).toContain('JwtAuthGuard');
  });
  it('is one entry of its own', () => {
    expect(MENU_ACTION_MAP.filter((m) => m.menuid === 253 || m.action === 'STAFF_PHONES')).toHaveLength(1);
  });
});
