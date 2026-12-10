import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SupportQuery } from './entities/support-query.entity';
import { SupportQueryStatusHistory } from './entities/support-query-status-history.entity';
import { JiraTicketWatch } from './entities/jira-ticket-watch.entity';
import { JiraWatchService } from './services/jira-watch.service';
import { SupportQueryService } from './services/support-query.service';
import { JiraClientService } from './services/jira-client.service';
import { SupportQueryController } from './controllers/support-query.controller';
import { PublicSupportController } from './controllers/public-support.controller';

@Module({
    imports: [TypeOrmModule.forFeature([SupportQuery, SupportQueryStatusHistory, JiraTicketWatch])],
    controllers: [SupportQueryController, PublicSupportController],
    providers: [SupportQueryService, JiraClientService, JiraWatchService],
    exports: [SupportQueryService],
})
export class SupportModule { }
