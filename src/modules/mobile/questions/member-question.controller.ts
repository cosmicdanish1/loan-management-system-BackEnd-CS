import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Public } from '../../auth/decorators';
import { MobileAudit, MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { MemberEtagInterceptor } from '../data/response-cache.interceptor';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';
import { QuestionService } from './question.service';
import { MEMBER_TEXT_MAX, plainText, QUESTION_TOPICS, QuestionTopic } from './question.types';

export class QuestionPageQuery {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
}
export class MoreDto {
  @Transform(({ value }) => plainText(value)) @IsNotEmpty() @IsString() @MaxLength(MEMBER_TEXT_MAX) text: string;
}
export class AskDto extends MoreDto {
  @IsIn(QUESTION_TOPICS) topic: QuestionTopic;
}
export class ReadDto {
  @IsOptional() @IsString() @Matches(/^\d{1,18}$/) upTo?: string;
}

/**
 * COM-04 "Your questions". The member is ALWAYS the signed-in one (token). The answers are never kept in the 45-second memory
 * of the other routes: what the member or the office just wrote must be there at once.
 */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile/requests')
export class MemberQuestionController {
  constructor(private readonly questions: QuestionService) {}

  @Get()
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'Own questions to the office, newest first (cursor paging)' })
  list(@CurrentMember() m: CurrentMemberInfo, @Query() q: QuestionPageQuery) {
    return this.questions.list(m.mbno, q.cursor, q.limit);
  }

  @Get(':id')
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'One own question with all its messages' })
  one(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string) {
    return this.questions.one(m.mbno, id);
  }

  @Post()
  @MobileAudit('QUESTION_SENT')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Ask the office a question. The same Idempotency-Key gives the same question back, never a second one.' })
  ask(@CurrentMember() m: CurrentMemberInfo, @Body() dto: AskDto, @Headers('idempotency-key') key?: string) {
    return this.questions.ask(m.mbno, dto.topic, dto.text, key);
  }

  @Post(':id/messages')
  @MobileAudit('QUESTION_MESSAGE')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Write more in an own question; it then waits for the office again' })
  more(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string, @Body() dto: MoreDto, @Headers('idempotency-key') key?: string) {
    return this.questions.writeMore(m.mbno, id, dto.text, key);
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The member has read the answer (up to message `upTo`, or everything)' })
  read(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string, @Body() dto: ReadDto) {
    return this.questions.markRead(m.mbno, id, dto?.upTo);
  }
}
