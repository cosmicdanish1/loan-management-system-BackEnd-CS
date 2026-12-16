// ES-786: every handler of the Create / Modify Users controller needs the window right, reads included.
import 'reflect-metadata';
import { UserManagementController } from '../../../src/modules/admin/controllers/user-management.controller';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';

const proto: any = UserManagementController.prototype;
// handlers that are separately gated by their own window (Logout User / active sessions) are listed here
const OWN_GATE = new Set(['forceLogout']);

describe('ES-786 user management controller window right', () => {
  const handlers = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor' && typeof proto[n] === 'function');
  it('has handlers', () => expect(handlers.length).toBeGreaterThan(10));
  it.each(handlers)('%s needs a window right or an administrator role', (name) => {
    const actions = Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, proto[name]);
    const roles = Reflect.getMetadata('roles', proto[name]);
    if (OWN_GATE.has(name)) return;
    expect(Boolean(actions?.length) || (Array.isArray(roles) && roles.length === 1 && roles[0] === 'administrator')).toBe(true);
  });
  it.each(['getAllUserActivities', 'getUserActivities', 'getUserLoginHistory', 'logUserActivity', 'findAllUsers', 'findUserById', 'getUserMenuRights'])('%s asks for USER_MANAGEMENT', (name) => {
    expect(Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, proto[name])).toContain('USER_MANAGEMENT');
  });
});
