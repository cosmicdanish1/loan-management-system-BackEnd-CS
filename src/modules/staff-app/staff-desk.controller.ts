import { BadRequestException, Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { staffPhoneOf } from '../auth/staff-phone';
import { isAdminUser } from '../auth/twofa/manage.guard';
import { SocietyCalendarService } from '../society-calendar/society-calendar.service';
import { AlsoRight } from './staff-also-right.guard';
import { StaffDeskService, wholeNumber } from './staff-desk.service';
import { StaffPage } from './staff-page.decorator';
import { StaffViewHistoryService } from './staff-view-history.service';

/**
 * ES-1270, ES-1273..1278: the Society Desk pages of the staff phone app. All GET: a phone can change nothing here.
 * A page about one member is written to the view history before it is answered (ES-1252).
 */
@ApiTags('Staff app')
@ApiBearerAuth()
@Controller('staff-app')
export class StaffDeskController {
  constructor(
    private readonly desk: StaffDeskService,
    private readonly calendar: SocietyCalendarService,
    private readonly history: StaffViewHistoryService,
  ) {}

  private async ofMember<T>(memberNo: string, req: any, read: (no: string) => Promise<T>): Promise<T> {
    const no = await this.desk.memberNo(memberNo);
    const answer = await read(no);
    await this.history.record(staffPhoneOf(req)!, no);
    return answer;
  }

  @Get('members/:memberNo/eligibility')
  @StaffPage()
  @AlsoRight(...ANY_WINDOW_RIGHT)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1273: loan eligibility, the same check as on the desktop. amount=0 asks for the limit' })
  eligibility(@Param('memberNo') memberNo: string, @Query('loanType') loanType: string, @Query('amount') amount: string, @Req() req: any) {
    return this.ofMember(memberNo, req, (no) => this.desk.eligibility(no, loanType, amount));
  }

  @Get('members/:memberNo/saakh')
  @StaffPage()
  @AlsoRight('SAAKH_SCORE', 'MEMBER_COMPLETE_DETAIL', 'LOAN_APP', 'MEMBER_MASTER')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1273: Saakh score' })
  saakh(@Param('memberNo') memberNo: string, @Req() req: any) {
    return this.ofMember(memberNo, req, (no) => this.desk.saakh(no));
  }

  @Get('members/:memberNo/ledger')
  @StaffPage()
  @AlsoRight('MEMBER_LEDGER_REPORT', 'MEMBER_LEDGER', 'MEMBER_DETAIL_LEDGER', 'DETAIL_LEDGER', 'MEMBER_LOAN_LEDGER')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "ES-1274: a member's statement, at most 12 months" })
  ledger(@Param('memberNo') memberNo: string, @Query('from') from: string, @Query('to') to: string, @Req() req: any) {
    return this.ofMember(memberNo, req, (no) => this.desk.ledger(no, from, to));
  }

  @Get('members/:memberNo/status')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1274: active, and the retirement date' })
  status(@Param('memberNo') memberNo: string, @Req() req: any) {
    return this.ofMember(memberNo, req, (no) => this.desk.status(no));
  }

  @Get('notices')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "ES-1275: the notice board and the person's own notes" })
  notices(@Req() req: any) {
    return this.desk.notices({ username: String(req.user?.username ?? 'unknown').slice(0, 100), isAdmin: isAdminUser(req.user) });
  }

  @Get('alerts')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1275: open system alerts' })
  alerts(@Query('limit') limit: string, @Req() req: any) {
    return this.desk.alerts(String(req.user?.username || 'system'), limit);
  }

  @Get('retiring')
  @StaffPage()
  @AlsoRight('MEMBER_STATUS')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1276: members who retire soon or have retired' })
  retiring(@Query('category') category: string, @Query('months') months: string) {
    return this.desk.retiring(category, months);
  }

  @Get('insurance')
  @StaffPage()
  @AlsoRight('GROUP_INSURANCE')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'ES-1277: group insurance by year' })
  insurance() {
    return this.desk.insurance();
  }

  @Get('figures')
  @StaffPage()
  @AlsoRight(...ANY_WINDOW_RIGHT)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "ES-1278: the society's figures, as on the desktop dashboard" })
  figures() {
    return this.desk.figures();
  }

  // ES-1270: the calendar as staff see it (never the administrator's "all")

  @Get('calendar/month')
  @StaffPage()
  month(@Query('year') year?: string, @Query('month') month?: string) {
    const now = new Date();
    return this.calendar.month(wholeNumber(year, 'year', now.getFullYear(), 1900, 2999), wholeNumber(month, 'month', now.getMonth() + 1, 1, 12));
  }

  @Get('calendar/upcoming')
  @StaffPage()
  upcoming(@Query('days') days?: string) {
    return this.calendar.upcoming(wholeNumber(days, 'days', 15, 1, 366));
  }

  @Get('calendar/holidays')
  @StaffPage()
  holidays(@Query('year') year?: string) {
    if (year !== undefined && !/^\d{4}$/.test(year)) throw new BadRequestException('year must be a year, such as 2026');
    return this.calendar.holidays(wholeNumber(year, 'year', new Date().getFullYear(), 1900, 2999));
  }
}
