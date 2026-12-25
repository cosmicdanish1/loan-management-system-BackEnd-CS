import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { AuthModule } from '../auth/auth.module';
import { GroupInsuranceModule } from '../group-insurance/group-insurance.module';
import { MemberLedgerModule } from '../member-ledger/member-ledger.module';
import { MemberStatusModule } from '../member-status/member-status.module';
import { NoticeModule } from '../notice/notice.module';
import { NotificationCentreModule } from '../notification-centre/notification-centre.module';
import { SocietyCalendarModule } from '../society-calendar/society-calendar.module';
import { SupportModule } from '../support/support.module';
import { LoanV2Module } from '../loan/loan-v2.module';
import { RdModule } from '../rd/rd.module';
import { SocietyCalculatorModule } from '../society-calculator/society-calculator.module';
import { StaffAlsoRightGuard } from './staff-also-right.guard';
import { StaffDeskController } from './staff-desk.controller';
import { StaffDeskService } from './staff-desk.service';
import { StaffReportController } from './staff-report.controller';
import { StaffSettingsService } from './staff-settings.service';
import { StaffAnnouncerService } from './staff-announcer.service';
import { StaffCertificateController } from './staff-certificate.controller';
import { StaffCertificateService } from './staff-certificate.service';
import { StaffHelloController } from './staff-hello.controller';
import { StaffHttpsService } from './staff-https.service';
import { StaffMemberController } from './staff-member.controller';
import { StaffMemberService } from './staff-member.service';
import { StaffPairController, StaffPhoneAdminController } from './staff-phone.controller';
import { StaffPhoneService } from './staff-phone.service';
import { StaffViewHistoryService } from './staff-view-history.service';

/** Staff calculator app on approved phones, office Wi-Fi only (epic ES-1244). Not Fibe Mobile, which is the members' app. */
@Module({
  imports: [AuthModule, LoanV2Module, RdModule, SocietyCalculatorModule, AdminModule, GroupInsuranceModule, MemberLedgerModule,
    MemberStatusModule, NoticeModule, NotificationCentreModule, SocietyCalendarModule, SupportModule],
  controllers: [StaffCertificateController, StaffHelloController, StaffPhoneAdminController, StaffPairController, StaffMemberController, StaffDeskController, StaffReportController],
  providers: [StaffHttpsService, StaffAnnouncerService, StaffCertificateService, StaffPhoneService, StaffMemberService, StaffViewHistoryService,
    StaffDeskService, StaffSettingsService, StaffAlsoRightGuard],
  exports: [StaffHttpsService, StaffPhoneService],
})
export class StaffAppModule {}
