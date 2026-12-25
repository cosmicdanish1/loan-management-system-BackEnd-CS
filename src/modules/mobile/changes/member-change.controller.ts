import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Length, Matches, MaxLength, ValidateIf } from 'class-validator';
import { Public } from '../../auth/decorators';
import { MobileAudit, MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { oneLine } from '../certificates/member-certificate.controller';
import { MemberEtagInterceptor } from '../data/response-cache.interceptor';
import { QuestionPageQuery } from '../questions/member-question.controller';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';
import { ChangeRequestService } from './change-request.service';
import { ADDRESS_MAX, CHANGE_WHATS, ChangeWhat, NOMINEE_MAX, RELATION_MAX, relationName, WHY_MAX } from './change.types';

export class AskChangeDto {
  @IsIn(CHANGE_WHATS) what: ChangeWhat;

  /** The new number (only for what = phone). */
  @ValidateIf((o) => o.what === 'phone') @IsString() @Matches(/^[6-9]\d{9}$/, { message: 'phone must be a 10-digit mobile number that starts with 6, 7, 8 or 9' }) phone?: string;
  /** The new address on one line (only for what = address). */
  @ValidateIf((o) => o.what === 'address') @Transform(({ value }) => oneLine(value)) @IsString() @Length(5, ADDRESS_MAX) address?: string;
  /** The new nominee (only for what = nominee). */
  @ValidateIf((o) => o.what === 'nominee') @Transform(({ value }) => oneLine(value)) @IsString() @Length(3, NOMINEE_MAX) nominee?: string;
  @ValidateIf((o) => o.what === 'nominee') @Transform(({ value }) => { const v = oneLine(value); return typeof v === 'string' ? relationName(v) : v; }) @IsString() @Length(2, RELATION_MAX) relation?: string;

  @IsOptional() @Transform(({ value }) => oneLine(value)) @IsString() @MaxLength(WHY_MAX) why?: string;
}

/** PRF-03. The member is ALWAYS the signed-in one (token); no route takes a member number. */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile/changes')
export class MemberChangeController {
  constructor(private readonly changes: ChangeRequestService) {}

  @Get()
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'Own requests to change a detail, newest first (cursor paging)' })
  list(@CurrentMember() m: CurrentMemberInfo, @Query() q: QuestionPageQuery) {
    return this.changes.list(m.mbno, q.cursor, q.limit);
  }

  @Get(':id')
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'One own request to change a detail' })
  one(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string) {
    return this.changes.one(m.mbno, id);
  }

  @Post()
  @MobileAudit('CHANGE_ASKED')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'X-Step-Up-Approval', required: true, description: 'App Code approval for CHANGE_REQUEST' })
  @ApiOperation({ summary: 'Ask for another phone number, address or nominee. The same Idempotency-Key gives the same request back, never a second one.' })
  ask(@CurrentMember() m: CurrentMemberInfo, @Body() dto: AskChangeDto, @Headers('idempotency-key') key?: string, @Headers('x-step-up-approval') approval?: string) {
    return this.changes.ask(m, { what: dto.what, value: dto[dto.what]!, relation: dto.relation, why: dto.why }, key, approval);
  }

  @Post(':id/stop')
  @HttpCode(HttpStatus.OK)
  @MobileAudit('CHANGE_STOPPED')
  @ApiOperation({ summary: 'Stop an own request. Works until the change has taken effect; needs no App Code.' })
  stop(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string) {
    return this.changes.stop(m.mbno, id);
  }
}
