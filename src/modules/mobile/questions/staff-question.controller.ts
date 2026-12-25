import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../auth/decorators';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { QuestionService } from './question.service';
import { ANSWER_TEXT_MAX, plainText, QuestionStatus } from './question.types';

export class StaffListQuery {
  @IsOptional() @IsIn(['SENT', 'READ', 'ANSWERED']) status?: QuestionStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
}
export class AnswerDto {
  @Transform(({ value }) => plainText(value)) @IsNotEmpty() @IsString() @MaxLength(ANSWER_TEXT_MAX) text: string;
  @IsString() @Matches(/^\d{1,18}$/) lastMessageId: string;
}

const staffName = (u: any): string => String(u?.username ?? u?.id ?? 'staff');

/** Panel "Questions" of the Mobile Control Center: normal STAFF login and the window's own right. Not published to the internet. */
@ApiTags('Mobile Control Center')
@ApiBearerAuth()
@RequireMenuAction('MOBILE_CONTROL_CENTER')
@Controller('admin/mobile/questions')
export class StaffQuestionController {
  constructor(private readonly questions: QuestionService) {}

  @Get()
  @ApiOperation({ summary: "Members' questions: the ones that wait first, longest waiting on top" })
  list(@Query() q: StaffListQuery) {
    return this.questions.staffList(q.status, q.limit);
  }

  @Get('counts')
  @ApiOperation({ summary: 'How many questions are new, read and answered, and how many wait for an answer' })
  counts() {
    return this.questions.counts();
  }

  @Post(':id/open')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open one question; the member then sees that the office has read it' })
  open(@Param('id') id: string, @CurrentUser() user: any) {
    return this.questions.open(id, staffName(user));
  }

  @Post(':id/answer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Answer the member. Refused (409) when there is a newer message than the one on the screen.' })
  answer(@Param('id') id: string, @Body() dto: AnswerDto, @CurrentUser() user: any) {
    return this.questions.answer(id, dto.text, dto.lastMessageId, staffName(user));
  }
}
