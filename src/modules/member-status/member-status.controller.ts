import { BoundedIntQueryPipe } from '../../common/pipes/query-parse.pipes';
import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../auth/entities/user.entity';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { MemberStatusService, StatusCategory } from './member-status.service';

@ApiTags('Member Status')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard)
@Controller('member-status')
export class MemberStatusController {
  constructor(private readonly service: MemberStatusService) {}

  @RequireMenuAction('MEMBER_STATUS') // ES-1110
  @Get('summary')
  @ApiOperation({ summary: 'Counts: ready to mark inactive / retired with RD left / retiring soon' })
  async summary(@Query('months', new BoundedIntQueryPipe('months', 12, 1, 120)) months: number) {
    return { success: true, data: await this.service.summary(months) };
  }

  @RequireMenuAction('MEMBER_STATUS') // ES-1110
  @Get('list')
  @ApiOperation({ summary: 'Members for one category (ready | retired-rd | upcoming)' })
  async list(
    @Query('category') category: StatusCategory,
    @Query('months', new BoundedIntQueryPipe('months', 12, 1, 120)) months: number,
    @Query('search') search?: string,
    @Query('limit', new BoundedIntQueryPipe('limit', 100, 1, 500)) limit: number = 100,
    @Query('offset', new BoundedIntQueryPipe('offset', 0, 0, 10000000)) offset: number = 0,
  ) {
    return {
      success: true,
      data: await this.service.list({
        category, months, search, limit, offset,
      }),
    };
  }

  @RequireMenuAction('MEMBER_STATUS') // ES-1110
  @Get(':memberNo/check')
  @ApiOperation({ summary: 'Active/inactive status of one member and any warnings' })
  async check(@Param('memberNo') memberNo: string) {
    return { success: true, data: await this.service.check(memberNo) };
  }

  @RequireMenuAction('MEMBER_STATUS') // ES-1110
  @Get(':memberNo/history')
  @ApiOperation({ summary: 'Mark-inactive / re-activate history of one member' })
  async history(@Param('memberNo') memberNo: string) {
    return { success: true, data: await this.service.history(memberNo) };
  }

  @Post(':memberNo/inactive')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Manually mark a member inactive (warnings need force=true)' })
  async markInactive(
    @Param('memberNo') memberNo: string,
    @Body() body: { reason: string; force?: boolean },
    @Req() req: any,
  ) {
    const by = req.user?.username || 'system';
    return { success: true, data: await this.service.markInactive(memberNo, body?.reason, body?.force === true, by) };
  }

  @Post(':memberNo/reactivate')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Make an inactive member active again' })
  async reactivate(@Param('memberNo') memberNo: string, @Body() body: { reason: string }, @Req() req: any) {
    const by = req.user?.username || 'system';
    return { success: true, data: await this.service.reactivate(memberNo, body?.reason, by) };
  }
}
