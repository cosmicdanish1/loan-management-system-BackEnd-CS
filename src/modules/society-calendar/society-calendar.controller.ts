import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, ParseIntPipe, Post, Put, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { isAdminUser } from '../auth/twofa/manage.guard';
import { AUDIENCES, EVENT_TYPES, REMIND_OPTIONS } from './society-calendar.schema';
import { EventInput, SocietyCalendarService } from './society-calendar.service';

const username = (req: any) => String(req?.user?.username ?? 'unknown').slice(0, 100);
const mustManage = (req: any) => {
  if (!isAdminUser(req?.user)) throw new ForbiddenException('Only an administrator can add or change calendar events');
};
/** `all=1` (every audience) is for administrators only. */
const wantsAll = (req: any, all?: string) => {
  if (all !== '1' && all !== 'true') return false;
  mustManage(req);
  return true;
};
const thisYear = () => Number(new Date().toLocaleString('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric' }));
const num = (v: string | undefined, fallback: number) => (v === undefined || v === '' ? fallback : Number(v));

@ApiTags('Society Calendar')
@Controller('society-calendar')
export class SocietyCalendarController {
  constructor(private readonly calendar: SocietyCalendarService) {}

  @ApiOperation({ summary: 'What the signed-in user may do, and the allowed choices' })
  @Get('access')
  access(@Req() req: any) {
    return { canManage: isAdminUser(req?.user), types: EVENT_TYPES, audiences: AUDIENCES, remindOptions: REMIND_OPTIONS };
  }

  @ApiOperation({ summary: 'Events starting in the next N days (staff view)' })
  @Get('upcoming')
  upcoming(@Req() req: any, @Query('days') days?: string, @Query('all') all?: string) {
    // ES-954: a bad `days` answers 400 instead of an empty list
    const n = num(days, 15);
    if (!Number.isInteger(n) || n < 1 || n > 366) throw new BadRequestException('days must be a whole number from 1 to 366');
    return this.calendar.upcoming(n, wantsAll(req, all));
  }

  @ApiOperation({ summary: 'Events touching one month (staff view)' })
  @Get('month')
  month(@Req() req: any, @Query('year') year?: string, @Query('month') month?: string, @Query('all') all?: string) {
    return this.calendar.month(num(year, thisYear()), num(month, new Date().getMonth() + 1), wantsAll(req, all));
  }

  @ApiOperation({ summary: 'Holiday list for a year (staff view)' })
  @Get('holidays')
  holidays(@Req() req: any, @Query('year') year?: string, @Query('all') all?: string) {
    return this.calendar.holidays(num(year, thisYear()), wantsAll(req, all));
  }

  @ApiOperation({ summary: 'All events of a year, every audience (administrators)' })
  @Get('manage')
  manage(@Req() req: any, @Query('year') year?: string) {
    mustManage(req);
    return this.calendar.manage(num(year, thisYear()));
  }

  @ApiOperation({ summary: 'Add an event' })
  @Post()
  create(@Req() req: any, @Body() body: EventInput) {
    mustManage(req);
    return this.calendar.create(body, username(req));
  }

  @ApiOperation({ summary: 'Change an event' })
  @Put(':id')
  update(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() body: EventInput) {
    mustManage(req);
    return this.calendar.update(id, body);
  }

  @ApiOperation({ summary: 'Delete an event' })
  @Delete(':id')
  async remove(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
    mustManage(req);
    await this.calendar.remove(id);
    return { success: true };
  }
}
