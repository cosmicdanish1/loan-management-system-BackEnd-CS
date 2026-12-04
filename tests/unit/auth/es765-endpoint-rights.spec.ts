import 'reflect-metadata';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { ROLES_KEY } from '../../../src/modules/auth/decorators/roles.decorator';
import { NotificationController } from '../../../src/modules/notification/controllers/notification.controller';
import { LoanReagreementController } from '../../../src/modules/loan/loan-reagreement.controller';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';
import { ReportV2Controller } from '../../../src/modules/report/report-v2.controller';
import { UtilityController } from '../../../src/modules/utility/utility.controller';

// ES-765: these routes used to be open to any signed-in user, whatever their rights.
const menu = (c: any, m: string) => Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, c.prototype[m]) as string[] | undefined;
const roles = (c: any, m: string) => Reflect.getMetadata(ROLES_KEY, c.prototype[m]) as string[] | undefined;
const guards = (c: any, m: string) => (Reflect.getMetadata('__guards__', c.prototype[m]) || []).map((g: any) => g.name);

describe('ES-765 endpoint rights', () => {
  it('notification send-one / EMI check / maturity check need Communication Hub or Notification Centre', () => {
    for (const m of ['sendOne', 'triggerEmiCheck', 'triggerMaturityCheck']) {
      expect(menu(NotificationController, m)).toEqual(expect.arrayContaining(['COMMUNICATION_HUB', 'NOTIFICATION_CENTRE']));
    }
  });
  it('the early-closure quote needs the Early Closure or EMI Chart right (the two windows that use it)', () => {
    expect(menu(LoanV2Controller, 'calculateEarlyClosure')).toEqual(['LOAN_EARLY_CLOSURE', 'EMI_CHART']);
  });
  it('the re-agreement quote needs the Loan Application right', () => {
    expect(menu(LoanReagreementController, 'quote')).toEqual(['LOAN_APP']);
  });
  it('report schedule create / execute and health alert resolve are administrator-only', () => {
    for (const [c, m] of [[ReportV2Controller, 'createReportSchedule'], [ReportV2Controller, 'executeReportSchedule'], [UtilityController, 'resolveAlert']] as const) {
      expect(roles(c, m)).toEqual(['administrator']);
      expect(guards(c, m)).toContain('RoleGuard');
    }
  });
});
