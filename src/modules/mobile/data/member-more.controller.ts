import { Controller, Get, Param, Query, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, Matches } from 'class-validator';
import { Response } from 'express';
import { Public } from '../../auth/decorators';
import { MobileAudit, MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { sendPdf } from '../certificates/member-certificate.controller';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';
import { MemberInsuranceService } from './member-insurance.service';
import { MemberLoanPagesService } from './member-loan-pages.service';
import { MemberCacheInterceptor } from './response-cache.interceptor';

class ClosureQuery {
  @IsOptional() @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'on must be YYYY-MM-DD' }) on?: string;
}

const ctx = (m: CurrentMemberInfo) => ({ mbno: m.mbno, deviceId: m.deviceId });

/** Insurance and four loan pages. The member is ALWAYS the signed-in one (token); no route takes a member number. */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile')
export class MemberMoreController {
  constructor(private readonly insuranceService: MemberInsuranceService, private readonly loans: MemberLoanPagesService) {}

  @Get('insurance')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Group insurance: premiums taken from the deposit, and the nominee' })
  insurance(@CurrentMember() m: CurrentMemberInfo) {
    return this.insuranceService.insurance(ctx(m));
  }

  @Get('loans/surety')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @MobileAudit('SURETY_VIEW')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Running loans of other members this member is surety for: name, kind of loan, paid on time' })
  surety(@CurrentMember() m: CurrentMemberInfo) {
    return this.loans.suretyLoans(ctx(m));
  }

  @Get('loans/eligibility')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'The largest new loan of each kind, by the rules of the desktop' })
  eligibility(@CurrentMember() m: CurrentMemberInfo) {
    return this.loans.borrow(ctx(m));
  }

  @Get('loans/:loanType/:caseNo/closure-quote')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'What it costs to close one own loan early. Nothing is booked.' })
  closureQuote(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string, @Query() q: ClosureQuery) {
    return this.loans.closureQuote(ctx(m), loanType, caseNo, q.on);
  }

  @Get('loans/:loanType/:caseNo/papers')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Papers of one own loan that really exist (new agreements)' })
  papers(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string) {
    return this.loans.papers(ctx(m), loanType, caseNo);
  }

  @Get('loans/:loanType/:caseNo/papers/:id/pdf')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @MobileAudit('LOAN_PAPER_PDF')
  @ApiOperation({ summary: "The member's copy of a new agreement as PDF, without signatures and sureties" })
  async paperPdf(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string, @Param('id') id: string, @Res() res: Response) {
    const { pdf, fileName } = await this.loans.paperPdf(ctx(m), loanType, caseNo, id);
    sendPdf(res, pdf, fileName);
  }
}
