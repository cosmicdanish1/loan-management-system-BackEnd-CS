import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import { IsISO8601, IsInt, IsNotEmpty, IsOptional, IsPositive, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { AuditLogService } from '../../common/logging/audit.service';
import { Public } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StaffPhonesWindow } from './staff-page.decorator';
import { StaffPhoneService } from './staff-phone.service';
import { StaffSettingsService } from './staff-settings.service';
import { StaffViewHistoryService } from './staff-view-history.service';

export class PhoneCodeDto {
  @IsInt() @IsPositive() userId: number;
}
export class ViewFilterDto {
  @IsOptional() @Type(() => Number) @IsInt() @IsPositive() userId?: number;
  @IsOptional() @Matches(/^\d{1,12}$/, { message: 'The member number must be a number.' }) memberNo?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true }) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsISO8601({ strict: true }) to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @IsPositive() @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @IsPositive() @Max(200) limit?: number;
}
export class StaffSettingsDto {
  @IsInt() @Min(0) @Max(1440) appLockMinutes: number;
}
export class PairDto {
  @IsString() @IsNotEmpty() @MaxLength(20) code: string;
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : value))
  @IsString() @IsNotEmpty() @MaxLength(60) phoneName: string;
  @Matches(/^[\w.+-]{1,20}$/) appVersion: string;
}

const who = (req: any): string => req.user?.username ?? 'unknown';
const audit = (by: string, text: string) => AuditLogService.record('CONFIG_CHANGED', by, `Staff phones: ${text}`);

/** ES-1248: phones are approved and ended here, on the desktop port, by people with the "Staff Phones" right (ES-1253). */
@ApiTags('Staff Phones')
@ApiBearerAuth()
@Controller('staff-phones')
@UseGuards(JwtAuthGuard)
export class StaffPhoneAdminController {
  constructor(private readonly phones: StaffPhoneService, private readonly history: StaffViewHistoryService, private readonly settings: StaffSettingsService) {}

  @Get('users')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'Staff users a phone can be approved for' })
  users() {
    return this.phones.users();
  }

  @Get('settings')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'ES-1267: settings of the phone app' })
  async readSettings() {
    return { appLockMinutes: await this.settings.appLockMinutes() };
  }

  @Put('settings')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'ES-1267: how often the phone app asks for the PIN or fingerprint' })
  async saveSettings(@Body() dto: StaffSettingsDto, @Req() req: any) {
    await this.settings.setAppLockMinutes(dto.appLockMinutes, who(req));
    audit(who(req), `the app asks for the PIN or fingerprint after ${dto.appLockMinutes} minutes`);
    return { appLockMinutes: dto.appLockMinutes };
  }

  @Get('history')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'Who opened which member on a phone, newest first. Read only.' })
  views(@Query() filter: ViewFilterDto) {
    return this.history.list(filter);
  }

  @Get()
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'Approved and blocked phones' })
  list() {
    return this.phones.list();
  }

  @Post('codes')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'One-time code to approve a phone of one user. Shown once.' })
  async createCode(@Body() dto: PhoneCodeDto, @Req() req: any) {
    const result = await this.phones.createCode(dto.userId, who(req));
    audit(who(req), `phone code made for user ${result.username}`);
    return result;
  }

  @Post(':id/block')
  @StaffPhonesWindow()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Block one phone. The user stays signed in on the desktop.' })
  async block(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const phone = await this.phones.block(id, who(req));
    audit(who(req), `phone ${phone.id} "${phone.name}" of user ${phone.userId} blocked`);
    return { id: phone.id, blocked: true };
  }

  @Delete(':id')
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'Remove one phone. It needs a new code to come back.' })
  async remove(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const phone = await this.phones.remove(id);
    audit(who(req), `phone ${phone.id} "${phone.name}" of user ${phone.userId} removed`);
    return { id: phone.id, removed: true };
  }
}

/** The phone's side: trades the code for the phone's own secret. */
@ApiTags('Staff App')
@Controller('staff-app')
export class StaffPairController {
  constructor(private readonly phones: StaffPhoneService) {}

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('pair')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve this phone with a one-time code' })
  async pair(@Body() dto: PairDto, @Req() req: any) {
    // the socket's address, not a header a caller could make up
    const { userId, approvedBy, ...answer } = await this.phones.pair(dto.code, dto.phoneName, dto.appVersion, String(req.socket?.remoteAddress ?? ''));
    audit(approvedBy, `phone ${answer.phoneId} "${dto.phoneName}" approved for user ${userId}`);
    return answer;
  }
}
