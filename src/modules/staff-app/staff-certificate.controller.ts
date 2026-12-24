import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { AuditLogService } from '../../common/logging/audit.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StaffCertificateService } from './staff-certificate.service';
import { StaffPhonesWindow } from './staff-page.decorator';

export class CertificateRequestDto {
  @IsString() @IsNotEmpty() @MaxLength(64) society: string;
  @Matches(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, { message: 'Use 3 to 63 small letters, digits and dashes for the server ID, for example fibe-example-01' })
  serverId: string;
  @IsOptional() @IsBoolean() replace?: boolean;
}
export class InstallCertificateDto {
  @IsString() @IsNotEmpty() @MaxLength(20_000) certificate: string;
}

const who = (req: any): string => req.user?.username ?? 'unknown';

/** ES-1246: used in the desktop window "Staff Phones", so it is on the desktop port and not under /staff-app. */
@ApiTags('Staff Phones')
@ApiBearerAuth()
@Controller('staff-phones/certificate')
@UseGuards(JwtAuthGuard)
export class StaffCertificateController {
  constructor(private readonly service: StaffCertificateService) {}

  @Get()
  @StaffPhonesWindow()
  @ApiOperation({ summary: 'Certificate request with its fingerprint, and the installed certificate with its end date' })
  status() {
    return this.service.status();
  }

  @Post('request')
  @StaffPhonesWindow()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Make this server\'s key and certificate request' })
  request(@Body() dto: CertificateRequestDto, @Req() req: any) {
    const result = this.service.createRequest(dto.society.trim(), dto.serverId, dto.replace);
    AuditLogService.record('CONFIG_CHANGED', who(req), `Staff phones: certificate request made for server ID ${dto.serverId}`);
    return result;
  }

  @Post('install')
  @StaffPhonesWindow()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Install the certificate signed by Kova' })
  async install(@Body() dto: InstallCertificateDto, @Req() req: any) {
    const result = await this.service.install(dto.certificate);
    AuditLogService.record('CONFIG_CHANGED', who(req), `Staff phones: certificate installed, valid until ${result.certificate?.validTo}`);
    return result;
  }
}
