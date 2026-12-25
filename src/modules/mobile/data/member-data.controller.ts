import { Controller, Get, Headers, Param, Query, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { clientCtx } from '../access/access.types';
import { StatementPdfService } from './statement-pdf.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Public } from '../../auth/decorators';
import { MobileAudit, MobileAuditInterceptor } from '../audit/mobile-audit.interceptor';
import { CurrentMember, MemberJwtGuard } from '../auth/member-jwt.guard';
import { CurrentMemberInfo } from '../auth/member-jwt.strategy';
import { MobileThrottlerGuard } from '../security/mobile-throttler.guard';
import { MemberDataService } from './member-data.service';
import { MemberDepositService } from './member-deposit.service';
import { MemberEarningsService } from './member-earnings.service';
import { MemberSalaryService } from './member-salary.service';
import { MemberCacheInterceptor } from './response-cache.interceptor';

class PageQuery {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

class LedgerQuery extends PageQuery {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' }) from: string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' }) to: string;
}

class StatementQuery {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' }) from: string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' }) to: string;
}

class CalendarUpcomingQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(366) days?: number;
}

class CalendarMonthQuery {
  @Type(() => Number) @IsInt() @Min(2000) @Max(2100) year: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(12) month: number;
}

const ctx = (m: CurrentMemberInfo) => ({ mbno: m.mbno, deviceId: m.deviceId });

/**
 * A member's own data. The member is ALWAYS the signed-in one (token); there is no route that takes a member number.
 * @Public() only switches off the staff login guard; MemberJwtGuard is the real guard.
 */
@ApiTags('Mobile member data')
@ApiBearerAuth()
@Public()
@UseGuards(MobileThrottlerGuard, MemberJwtGuard)
@UseInterceptors(MobileAuditInterceptor)
@Controller('mobile')
export class MemberDataController {
  constructor(
    private readonly data: MemberDataService,
    private readonly pdf: StatementPdfService,
    private readonly deposits: MemberDepositService,
    private readonly earned: MemberEarningsService,
    private readonly salary: MemberSalaryService,
  ) {}

  @Get('home')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'One-call dashboard: balances, next EMI, notice count' })
  home(@CurrentMember() m: CurrentMemberInfo) {
    return this.data.home(ctx(m));
  }

  @Get('profile')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Own profile and nominee (identifiers masked)' })
  profile(@CurrentMember() m: CurrentMemberInfo) {
    return this.data.profile(ctx(m));
  }

  @Get('accounts')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Shares, compulsory deposit and savings accounts' })
  accounts(@CurrentMember() m: CurrentMemberInfo) {
    return this.data.accounts(ctx(m));
  }

  @Get('deposits/recurring')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Own recurring deposit (RD/CD): balance, months of this financial year and the interest estimate' })
  recurringDeposit(@CurrentMember() m: CurrentMemberInfo) {
    return this.deposits.recurring(ctx(m));
  }

  @Get('earnings')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Own dividend and deposit interest of the last five financial years, only what was really credited' })
  earnings(@CurrentMember() m: CurrentMemberInfo) {
    return this.earned.earnings(ctx(m));
  }

  @Get('salary-deductions')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Own monthly deductions of the last twelve months: asked, received, parts and what is missing' })
  salaryDeductions(@CurrentMember() m: CurrentMemberInfo) {
    return this.salary.deductions(ctx(m));
  }

  @Get('loans')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Own loans (active first)' })
  loans(@CurrentMember() m: CurrentMemberInfo) {
    return this.data.loans(ctx(m));
  }

  @Get('loans/:loanType/:caseNo')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'One loan: identified by loan type + case number (case numbers alone are not unique)' })
  loan(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string) {
    return this.data.loan(ctx(m), loanType, caseNo);
  }

  @Get('loans/:loanType/:caseNo/schedule')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'EMI schedule' })
  schedule(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string) {
    return this.data.schedule(ctx(m), loanType, caseNo);
  }

  @Get('loans/:loanType/:caseNo/payments')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Repayments received, newest first (cursor paging)' })
  payments(@CurrentMember() m: CurrentMemberInfo, @Param('loanType') loanType: string, @Param('caseNo') caseNo: string, @Query() q: PageQuery) {
    return this.data.payments(ctx(m), loanType, caseNo, q.cursor, q.limit);
  }

  @Get('ledger')
  @MobileAudit('LEDGER_VIEW')
  @ApiOperation({ summary: 'Passbook / member ledger for a date range, newest first. Older than 12 months needs the App Code approval (LARGE_STATEMENT).' })
  ledger(@CurrentMember() m: CurrentMemberInfo, @Query() q: LedgerQuery, @Headers('x-step-up-approval') approval?: string) {
    return this.data.ledgerPage(ctx(m), q, approval);
  }

  @Get('statements/ledger')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @MobileAudit('STATEMENT_REQUEST')
  @ApiOperation({ summary: 'Ledger statement as a PDF (legacy letterhead). Max 2 at a time, per-member daily cap. Older than 12 months needs the App Code approval (LARGE_STATEMENT).' })
  async statementPdf(@CurrentMember() m: CurrentMemberInfo, @Query() q: StatementQuery, @Headers('x-step-up-approval') approval: string | undefined, @Req() req: any, @Res() res: Response) {
    const { pdf, fileName } = await this.pdf.statement(ctx(m), q, approval, clientCtx(req));
    res.status(200).set({
      'Content-Type': 'application/pdf',
      'Content-Length': String(pdf.length),
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'private, no-store',
    });
    res.end(pdf);
  }

  @Get('notices')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Notices published for the mobile app and meant for this member' })
  notices(@CurrentMember() m: CurrentMemberInfo) {
    return this.data.notices(ctx(m));
  }

  @Get('calendar/upcoming')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Society calendar: upcoming holidays and events for this member (read-only)' })
  calendarUpcoming(@CurrentMember() m: CurrentMemberInfo, @Query() q: CalendarUpcomingQuery) {
    return this.data.calendarUpcoming(ctx(m), q.days);
  }

  @Get('calendar')
  @UseInterceptors(MemberCacheInterceptor)
  @ApiOperation({ summary: 'Society calendar: one month of holidays and events for this member (read-only)' })
  calendarMonth(@CurrentMember() m: CurrentMemberInfo, @Query() q: CalendarMonthQuery) {
    return this.data.calendarMonth(ctx(m), q.year, q.month);
  }
}
