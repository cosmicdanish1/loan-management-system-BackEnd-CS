import { Body, Controller, Get, Headers, Param, Post, Query, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength, ValidateIf } from 'class-validator';
import { Response } from 'express';
import { Public } from '../../auth/decorators';
import { MobileAudit, MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { MemberEtagInterceptor } from '../data/response-cache.interceptor';
import { QuestionPageQuery } from '../questions/member-question.controller';
import { plainText } from '../questions/question.types';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';
import { CertificateRequestService } from './certificate-request.service';
import { ASKED_KINDS, AskedKind, Purpose, PURPOSES, WORDS_MAX } from './certificate.types';

/** Plain text on one line. */
export const oneLine = (v: unknown): unknown => {
  const text = plainText(v);
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : text;
};

export class AskCertificateDto {
  @IsIn(ASKED_KINDS) kind: AskedKind;
  @IsIn(PURPOSES) purpose: Purpose;
  /** Needed for `other`; for the other purposes it is not looked at and not kept. */
  @ValidateIf((o) => o.purpose === 'other') @Transform(({ value }) => oneLine(value)) @IsNotEmpty() @IsString() @MaxLength(WORDS_MAX) words?: string;
}

export const sendPdf = (res: Response, pdf: Buffer, fileName: string): void => {
  res.status(200).set({
    'Content-Type': 'application/pdf',
    'Content-Length': String(pdf.length),
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Cache-Control': 'private, no-store',
  });
  res.end(pdf);
};

/** DOC-03 / DOC-04. The member is ALWAYS the signed-in one (token); no route takes a member number. */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile/certificates')
export class MemberCertificateController {
  constructor(private readonly certificates: CertificateRequestService) {}

  @Get()
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'Own certificates and requests, newest first (cursor paging)' })
  list(@CurrentMember() m: CurrentMemberInfo, @Query() q: QuestionPageQuery) {
    return this.certificates.list(m.mbno, q.cursor, q.limit);
  }

  @Get(':id')
  @UseInterceptors(MemberEtagInterceptor)
  @ApiOperation({ summary: 'One own certificate or request' })
  one(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string) {
    return this.certificates.one(m.mbno, id);
  }

  @Get(':id/pdf')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @MobileAudit('CERTIFICATE_PDF')
  @ApiOperation({ summary: 'The signed certificate as a PDF, once it is ready' })
  async pdf(@CurrentMember() m: CurrentMemberInfo, @Param('id') id: string, @Res() res: Response) {
    const { pdf, fileName } = await this.certificates.pdf(m.mbno, id);
    sendPdf(res, pdf, fileName);
  }

  @Post()
  @MobileAudit('CERTIFICATE_ASKED')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Ask for a balance or no-dues certificate. The same Idempotency-Key gives the same request back, never a second one.' })
  ask(@CurrentMember() m: CurrentMemberInfo, @Body() dto: AskCertificateDto, @Headers('idempotency-key') key?: string) {
    return this.certificates.ask(m.mbno, dto, key);
  }
}
