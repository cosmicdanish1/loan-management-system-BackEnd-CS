import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../auth/decorators';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { StaffUser } from '../certificates/certificate-request.service';
import { plainText } from '../questions/question.types';
import { ChangeRequestService } from './change-request.service';
import { REFUSE_MAX, STAFF_STATUSES, StaffChangeStatus } from './change.types';

export class StaffChangeQuery {
  @IsOptional() @IsIn(STAFF_STATUSES) status?: StaffChangeStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
}
export class CalledBackDto {
  @IsString() @Matches(/^\d{10}$/) phone: string;
}
export class ApproveChangeDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/) version: string;
  /** Nominee only: the signed form is in the office. */
  @IsOptional() @IsBoolean() paper?: boolean;
}
export class RefuseChangeDto {
  @Transform(({ value }) => plainText(value)) @IsNotEmpty() @IsString() @MaxLength(REFUSE_MAX) reason: string;
}

const staff = (u: any): StaffUser => ({ id: Number(u?.id), name: String(u?.username ?? u?.id ?? 'staff').slice(0, 100) });

/**
 * Page "Changes" of the Mobile Control Center. Everything needs the right for that window; approving also needs the right to Member
 * Master (checked in the service). Not published to the internet.
 */
@ApiTags('Mobile Control Center')
@ApiBearerAuth()
@RequireMenuAction('MOBILE_CONTROL_CENTER')
@Controller('admin/mobile/changes')
export class StaffChangeController {
  constructor(private readonly changes: ChangeRequestService) {}

  @Get()
  @ApiOperation({ summary: 'Changes of details members asked for; what the office has to do comes first' })
  list(@Query() q: StaffChangeQuery) {
    return this.changes.staffList(q.status, q.limit);
  }

  @Get('counts')
  @ApiOperation({ summary: 'How many wait for a call, for an approval and for their time' })
  counts() {
    return this.changes.counts();
  }

  @Get(':id')
  @ApiOperation({ summary: 'One request: old and new value, and the registered number to call' })
  one(@Param('id') id: string, @CurrentUser() user: any) {
    return this.changes.staffOne(staff(user), id);
  }

  @Post(':id/called-back')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The member was called on the registered number and confirmed the change' })
  calledBack(@Param('id') id: string, @Body() dto: CalledBackDto, @CurrentUser() user: any) {
    return this.changes.calledBack(staff(user), id, dto.phone);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve. An address changes at once, a phone number or nominee after the waiting time. Phone and nominee: not by the person who called.' })
  approve(@Param('id') id: string, @Body() dto: ApproveChangeDto, @CurrentUser() user: any) {
    return this.changes.approve(staff(user), id, dto.version, dto.paper === true);
  }

  @Post(':id/refuse')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refuse with a reason the member can read; possible until the change has taken effect' })
  refuse(@Param('id') id: string, @Body() dto: RefuseChangeDto, @CurrentUser() user: any) {
    return this.changes.refuse(staff(user), id, dto.reason);
  }
}
