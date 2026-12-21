import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiChatController } from './ai-chat.controller';
import { AiChatService } from './ai-chat.service';
import { AiChatLog } from './entities/ai-chat-log.entity';
import { KovaConversation } from './entities/kova-conversation.entity';
import { KovaAudit } from './entities/kova-audit.entity';
import { KovaChat } from './entities/kova-chat.entity';
import { KovaFeedback } from './entities/kova-feedback.entity';
import { KovaCorrection } from './entities/kova-correction.entity';
import { KovaFeedbackService } from './kova-feedback.service';
import { KovaAccess, KovaStrike } from './entities/kova-guard.entities';
import { KovaGuardService } from './kova-guard.service';
import { KovaDataService } from './kova-data.service';
import { KovaExportService } from './kova-export.service';
import { KnowledgeService } from './knowledge.service';
import { AuthModule } from '../auth/auth.module';
import { SearchModule } from '../search/search.module';
import { MemberLedgerModule } from '../member-ledger/member-ledger.module';
import { KovaToolRegistry } from './tools/kova-tool-registry.service';
import { KovaAgentService } from './tools/kova-agent.service';
import { KovaMemberTools } from './tools/member-tools';
import { KovaLoanTools } from './tools/loan-tools';
import { LoanV2Module } from '../loan/loan-v2.module';
import { ReportV2Module } from '../report/report-v2.module';
import { KovaDepositTools } from './tools/deposit-tools';
import { KovaSocietyTools } from './tools/society-tools';
import { MemberV2Module } from '../member/member-v2.module';
import { UtilitiesModule } from '../utilities/utilities.module';
import { GroupInsuranceModule } from '../group-insurance/group-insurance.module';
import { NoticeModule } from '../notice/notice.module';
import { SocietyCalendarModule } from '../society-calendar/society-calendar.module';
import { TransactionV2Module } from '../transaction/transaction-v2.module';
import { RdModule } from '../rd/rd.module';
import { AdminModule } from '../admin/admin.module';
import { KovaEngineService } from './kova-engine.service';
import { KovaImportService } from './kova-import.service';
import { KovaLoadService } from './kova-load.service';
import { KovaSetupService } from './kova-setup.service';
import { KovaMoreTools } from './tools/more-tools';
import { SystemUpdateModule } from '../system-update/system-update.module';
import { KovaStatementTools } from './tools/statement-tools';
import { KovaWindowTools } from './tools/window-tools';
import { KovaBookTools } from './tools/book-tools';
import { CashBookModule } from '../cashbook/cashbook.module';
import { DayBookModule } from '../daybook/daybook.module';

@Module({
  imports: [TypeOrmModule.forFeature([AiChatLog, KovaConversation, KovaAudit, KovaChat, KovaFeedback, KovaCorrection, KovaStrike, KovaAccess]), AuthModule, SearchModule, MemberLedgerModule, LoanV2Module, CashBookModule, DayBookModule, ReportV2Module, MemberV2Module, UtilitiesModule, GroupInsuranceModule, NoticeModule, SocietyCalendarModule, AdminModule, RdModule, TransactionV2Module, SystemUpdateModule],
  controllers: [AiChatController],
  providers: [AiChatService, KnowledgeService, KovaToolRegistry, KovaAgentService, KovaMemberTools, KovaLoanTools, KovaBookTools, KovaWindowTools, KovaDepositTools, KovaSocietyTools, KovaStatementTools, KovaMoreTools, KovaSetupService, KovaEngineService, KovaImportService, KovaLoadService, KovaDataService, KovaExportService, KovaFeedbackService, KovaGuardService],
  exports: [AiChatService, KnowledgeService, KovaToolRegistry],
})
export class AiChatModule {}
