import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Response } from 'express';
import { CurrentUser } from '../../auth/decorators';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { plainText } from '../questions/question.types';
import { CertificateRequestService, StaffUser } from './certificate-request.service';
import { CertificateStatus, REASON_MAX, SCAN_MAX_BYTES } from './certificate.types';
import { sendPdf } from './member-certificate.controller';

export class StaffCertificateQuery {
  @IsOptional() @IsIn(['IN_REVIEW', 'READY', 'REFUSED']) status?: CertificateStatus;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
}
export class StartShareDto {
  @IsString() @Matches(/^\d{1,18}$/, { message: 'Enter a member number' }) mbno: string;
}
export class GiveDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/) version: string;
}
export class RefuseDto {
  @Transform(({ value }) => plainText(value)) @IsNotEmpty() @IsString() @MaxLength(REASON_MAX) reason: string;
}

const staff = (u: any): StaffUser => ({ id: Number(u?.id), name: String(u?.username ?? u?.id ?? 'staff').slice(0, 100) });

/**
 * Page "Certificates" of the Mobile Control Center. Everything needs the right for that window; whatever touches one certificate also
 * needs the right for its desktop window (WINDOW_RIGHTS, checked in the service). Not published to the internet.
 */
@ApiTags('Mobile Control Center')
@ApiBearerAuth()
@RequireMenuAction('MOBILE_CONTROL_CENTER')
@Controller('admin/mobile/certificates')
export class StaffCertificateController {
  constructor(private readonly certificates: CertificateRequestService) {}

  @Get()
  @ApiOperation({ summary: 'Certificates members asked for and share certificates of the office; what waits comes first' })
  list(@Query() q: StaffCertificateQuery, @CurrentUser() user: any) {
    return this.certificates.staffList(staff(user), q.status, q.limit);
  }

  @Get('counts')
  @ApiOperation({ summary: 'How many certificates wait, are ready and were refused' })
  counts() {
    return this.certificates.counts();
  }

  @Post('share')
  @ApiOperation({ summary: 'Start a share certificate for one member; the member sees it only when it is given' })
  startShare(@Body() dto: StartShareDto, @CurrentUser() user: any) {
    return this.certificates.startShare(staff(user), dto.mbno);
  }

  @Get(':id/paper')
  @ApiOperation({ summary: 'The text of a balance certificate, to print and sign' })
  paper(@Param('id') id: string, @CurrentUser() user: any) {
    return this.certificates.balancePaper(staff(user), id);
  }

  @Post(':id/scan')
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: SCAN_MAX_BYTES, files: 1 } })) // kept in memory, then in the database: never in a folder
  @ApiOperation({ summary: 'Upload the signed paper (PDF, JPG or PNG, 5 MB). The member does not see it yet.' })
  upload(@Param('id') id: string, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user: any) {
    return this.certificates.upload(staff(user), id, file?.buffer);
  }

  @Get(':id/scan')
  @ApiOperation({ summary: 'The uploaded scan, as the member will get it' })
  async scan(@Param('id') id: string, @CurrentUser() user: any, @Res() res: Response) {
    sendPdf(res, await this.certificates.scan(staff(user), id), `certificate-${id}.pdf`);
  }

  @Post(':id/give')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Give the scan to the member. Refused (409) when it is not the scan on the screen, or when a no-dues member has a running loan.' })
  give(@Param('id') id: string, @Body() dto: GiveDto, @CurrentUser() user: any) {
    return this.certificates.give(staff(user), id, dto.version);
  }

  @Post(':id/refuse')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refuse with a reason the member can read' })
  refuse(@Param('id') id: string, @Body() dto: RefuseDto, @CurrentUser() user: any) {
    return this.certificates.refuse(staff(user), id, dto.reason);
  }

  @Post(':id/take-back')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'A wrong paper was given: take it out of the app; the request waits again' })
  takeBack(@Param('id') id: string, @CurrentUser() user: any) {
    return this.certificates.takeBack(staff(user), id);
  }
}
