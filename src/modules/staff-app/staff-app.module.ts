import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LoanV2Module } from '../loan/loan-v2.module';
import { RdModule } from '../rd/rd.module';
import { SocietyCalculatorModule } from '../society-calculator/society-calculator.module';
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
  imports: [AuthModule, LoanV2Module, RdModule, SocietyCalculatorModule],
  controllers: [StaffCertificateController, StaffHelloController, StaffPhoneAdminController, StaffPairController, StaffMemberController],
  providers: [StaffHttpsService, StaffAnnouncerService, StaffCertificateService, StaffPhoneService, StaffMemberService, StaffViewHistoryService],
  exports: [StaffHttpsService, StaffPhoneService],
})
export class StaffAppModule {}
