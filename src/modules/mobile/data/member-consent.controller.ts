import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, Min } from 'class-validator';
import { Public } from '../../auth/decorators';
import { clientCtx } from '../access/access.types';
import { ContentService } from '../admin/content.service';
import { MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';

class AcceptDto {
  @IsOptional() @IsInt() @Min(1) termsVersion?: number;
  @IsOptional() @IsInt() @Min(1) privacyVersion?: number;
}

/** ES-242: has this member accepted the newest Terms and Privacy? Never cached. */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile/consent')
export class MemberConsentController {
  constructor(private readonly content: ContentService) {}

  @Get()
  @ApiOperation({ summary: 'Terms/Privacy versions the member still has to accept' })
  pending(@CurrentMember() m: CurrentMemberInfo) {
    return this.content.pendingConsent(m.mbno);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept the newest Terms and/or Privacy' })
  accept(@Body() dto: AcceptDto, @CurrentMember() m: CurrentMemberInfo, @Req() req: any) {
    return this.content.accept(m.mbno, dto, clientCtx(req).ip);
  }
}
