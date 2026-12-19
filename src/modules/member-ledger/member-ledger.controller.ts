import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { Controller, Get, Query, Logger } from '@nestjs/common';
import { MemberLedgerService } from './member-ledger.service';
import {
  GetMemberLedgerDto,
  MemberLedgerSummaryDto,
  HeadMasterDto,
  ValidateMemberDto,
  GetMemberDetailLedgerDto,
  MemberDetailLedgerSummaryDto
} from './dto/member-ledger.dto';
import { MemberLedgerContextDto } from './dto/member-ledger.dto';

@Controller('member-ledger')
export class MemberLedgerController {
  private readonly logger = new Logger(MemberLedgerController.name);

  constructor(private readonly memberLedgerService: MemberLedgerService) { }

  @RequireMenuAction('MEMBER_LEDGER_REPORT', 'MEMBER_LEDGER', 'MEMBER_DETAIL_LEDGER', 'DETAIL_LEDGER', 'MEMBER_LOAN_LEDGER') // ES-1171
  @Get('report')
  async getMemberLedgerReport(@Query() dto: GetMemberLedgerDto): Promise<MemberLedgerSummaryDto> {
    this.logger.log(`Generating member ledger report for member: ${dto.memberNumber}, head: ${dto.headCode}, period: ${dto.fromDate} to ${dto.toDate}`);

    const report = await this.memberLedgerService.getMemberLedgerReport(dto);

    return report;
  }

  @RequireMenuAction('MEMBER_LEDGER_REPORT', 'MEMBER_LEDGER', 'MEMBER_DETAIL_LEDGER', 'DETAIL_LEDGER', 'MEMBER_LOAN_LEDGER') // ES-1171
  @Get('detail-report')
  async getMemberDetailLedgerReport(@Query() dto: GetMemberDetailLedgerDto): Promise<MemberDetailLedgerSummaryDto> {
    this.logger.log(`Generating member detail ledger report for member: ${dto.memberNumber}, period: ${dto.fromDate} to ${dto.toDate}`);

    const report = await this.memberLedgerService.getMemberDetailLedgerReport(dto);

    return report;
  }

  @RequireMenuAction('MEMBER_LEDGER_REPORT', 'MEMBER_LEDGER', 'MEMBER_DETAIL_LEDGER', 'DETAIL_LEDGER', 'MEMBER_LOAN_LEDGER') // ES-1171
  @Get('detail-columnar')
  async getMemberColumnarLedgerReport(@Query() dto: GetMemberDetailLedgerDto): Promise<any> {
    this.logger.log(`Generating columnar member ledger for member: ${dto.memberNumber}, period: ${dto.fromDate} to ${dto.toDate}`);
    return this.memberLedgerService.getMemberColumnarLedgerReport(dto);
  }

  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
  @Get('validate-member')
  async validateMember(@Query() dto: ValidateMemberDto): Promise<{ exists: boolean; memberName?: string; memberNumber: string }> {
    this.logger.log(`Validating member: ${dto.memberNumber}`);

    const result = await this.memberLedgerService.validateMember(dto);

    return result;
  }

  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
  @Get('member-context')
  async getMemberLedgerContext(@Query() dto: ValidateMemberDto): Promise<MemberLedgerContextDto> {
    return this.memberLedgerService.getMemberLedgerContext(dto);
  }

  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
  @Get('head-masters')
  async getHeadMasters(): Promise<HeadMasterDto[]> {
    this.logger.log('Fetching head masters for dropdown');

    const heads = await this.memberLedgerService.getHeadMasters();

    return heads;
  }


}
