import 'reflect-metadata';
import { REQUIRE_MENU_ACTION_KEY } from '../../../src/modules/auth/guards/menu-right.guard';
import { LoanReagreementController } from '../../../src/modules/loan/loan-reagreement.controller';
import { ReportV2Controller } from '../../../src/modules/report/report-v2.controller';
import { DemandGenerationController } from '../../../src/modules/transaction/demand-generation.controller';
import { MobileAdminController } from '../../../src/modules/mobile/admin/mobile-admin.controller';

// ES-772: these routes passed authorization for any signed-in user and only failed on their input.
const menu = (c: any, m: string) => Reflect.getMetadata(REQUIRE_MENU_ACTION_KEY, c.prototype[m]) as string[] | undefined;

describe('ES-772 endpoint rights', () => {
  it('re-agreement apply needs the Loan Application right', () => expect(menu(LoanReagreementController, 'apply')).toEqual(['LOAN_APP']));
  it('passbook reset needs the Pass Book Printing right', () => expect(menu(ReportV2Controller, 'resetPassbookPrinting')).toEqual(['PASS_BOOK_PRINTING']));
  it('demand import preview needs the Import Demand List right', () => expect(menu(DemandGenerationController, 'previewImport')).toEqual(['IMPORT_DEMAND_LIST']));
  it('mobile MPIN reset needs the Mobile Control Center right on the method itself', () => expect(menu(MobileAdminController, 'resetMpin')).toEqual(['MOBILE_CONTROL_CENTER']));
});
