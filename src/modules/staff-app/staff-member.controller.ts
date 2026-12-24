import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { staffPhoneOf } from '../auth/staff-phone';
import { SocietyCalculatorService } from '../society-calculator/society-calculator.service';
import { StaffMemberService } from './staff-member.service';
import { StaffPage } from './staff-page.decorator';
import { StaffViewHistoryService } from './staff-view-history.service';

/** ES-1251: the pages the calculators on a staff phone read. All GET: a phone can change nothing. */
@ApiTags('Staff app')
@ApiBearerAuth()
@Controller('staff-app')
export class StaffMemberController {
  constructor(
    private readonly members: StaffMemberService,
    private readonly calculator: SocietyCalculatorService,
    private readonly history: StaffViewHistoryService,
  ) {}

  @Get('rules')
  @StaffPage()
  @ApiOperation({ summary: 'Live Business Rules, the same as society-calculator/rules' })
  rules() {
    return this.calculator.getRules();
  }

  @Get('members')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Find a member by number or name: at most 8, number and name only' })
  search(@Query('q') q: string) {
    return this.members.search(q);
  }

  @Get('members/:memberNo')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Running loans, RD and shares of one member, without private details' })
  async member(@Param('memberNo') memberNo: string, @Req() req: any) {
    const answer = await this.members.member(memberNo);
    await this.history.record(staffPhoneOf(req)!, answer.memberNo); // ES-1252
    return answer;
  }
}
