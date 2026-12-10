import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
  HttpStatus,
  Put,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiParam,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';
import { DayEndService } from '../services/day-end.service';
import { DatePolicyService } from '../services/date-policy.service';
import {
  InitiateDayEndDto,
  DayEndProcessResponseDto,
  DayEndSummaryDto,
  InterestCalculationResultDto,
} from '../dto';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';

@ApiTags('Day-End Processing')
@ApiBearerAuth()
// BUG FIX: was commented out — any logged-in user, any role, could trigger or
// reset Day-End (only the app-wide JwtAuthGuard applied, which just checks for
// a valid token). RoleGuard/PermissionsGuard both have an "administrator"
// master-bypass, so the admin account always passes regardless of the specific
// decorator below.
@UseGuards(JwtAuthGuard, RoleGuard, PermissionsGuard)
@Controller('admin/day-end')
export class DayEndController {
  constructor(private readonly dayEndService: DayEndService, private readonly datePolicy: DatePolicyService) { }

  @RequireMenuAction('DAY_END')
  @Get('snapshot/:date')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @ApiOperation({ summary: 'Head-balance snapshot saved by Day-End for a closed day' })
  async getHeadSnapshot(@Param('date') date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Date must be YYYY-MM-DD.');
    return this.dayEndService.getHeadSnapshot(date);
  }

  @RequireMenuAction('DAY_END')
  @Post('initiate')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Initiate day-end processing' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Day-end process initiated successfully',
    type: DayEndProcessResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Day-end already completed or another process is running',
  })
  async initiateDayEnd(
    @Body() initiateDayEndDto: InitiateDayEndDto,
    @CurrentUser() user: any,
  ): Promise<DayEndProcessResponseDto> {
    // Use default user ID if not authenticated
    const userId = user?.id || 1;
    return this.dayEndService.initiateDayEnd(initiateDayEndDto, userId);
  }

  @Get('summary')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.ACCOUNTANT)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Get current day-end summary' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Current day-end summary retrieved successfully',
  })
  async getCurrentDayEndSummary() {
    return this.dayEndService.getCurrentDayEndSummary();
  }

  // BUG FIX: getworkingdate starts empty and nothing else can create the
  // first row — see DayEndService.initializeWorkingDate for the full story.
  @RequireMenuAction('DAY_END')
  @Post('initialize')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Create the genesis getworkingdate row (only when none exists)' })
  async initializeWorkingDate(@Body('workingDate') workingDate: string) {
    return this.dayEndService.initializeWorkingDate(workingDate);
  }

  @Delete('working-date')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Reset a mis-set initial working date (only before any day-end has completed)' })
  async resetWorkingDate() {
    return this.dayEndService.resetWorkingDate();
  }

  // ---- Date settings: per window, the Day-End working date (default) or the real date of the day ----
  @RequireMenuAction('DAY_END')
  @Get('date-policy')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Date settings: every configurable window with its mode (WORKING or SYSTEM)' })
  async getDatePolicy() {
    return { windows: await this.datePolicy.list(), lock: await this.datePolicy.getLockState() };
  }

  // ES-625: the settings are locked; changing them needs the admin's password and an approver's authenticator code.
  @RequireMenuAction('DAY_END')
  @Post('date-policy/unlock')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Unlock the date settings for a short time (password + approver code)' })
  async unlockDatePolicy(@Body() body: { password?: string; code?: string }, @CurrentUser() user: any) {
    return { lock: await this.datePolicy.unlock({ id: user?.id, username: user?.username || 'admin' }, String(body?.password ?? ''), String(body?.code ?? '')) };
  }

  @RequireMenuAction('DAY_END')
  @Post('date-policy/lock')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Lock the date settings again at once' })
  async lockDatePolicy(@CurrentUser() user: any) {
    return { lock: await this.datePolicy.lock(user?.username || 'admin') };
  }

  @RequireMenuAction('DAY_END')
  @Put('date-policy')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Save date settings (a list of { windowKey, mode }); every change is logged' })
  async saveDatePolicy(@Body('changes') changes: any, @CurrentUser() user: any) {
    return this.datePolicy.save(changes, user?.username || 'admin', 'screen');
  }

  @RequireMenuAction('DAY_END')
  @Get('date-policy/export')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Export the date settings as a file' })
  async exportDatePolicy() {
    return this.datePolicy.exportFile();
  }

  @RequireMenuAction('DAY_END')
  @Post('date-policy/import/preview')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Check an exported date-settings file and say what it would change (writes nothing)' })
  async previewDatePolicyImport(@Body('file') file: any) {
    return this.datePolicy.previewImport(file);
  }

  @RequireMenuAction('DAY_END')
  @Post('date-policy/import')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Apply an exported date-settings file' })
  async importDatePolicy(@Body('file') file: any, @CurrentUser() user: any) {
    const preview = await this.datePolicy.previewImport(file);
    return this.datePolicy.save(preview.changes, user?.username || 'admin', 'import');
  }

  @RequireMenuAction('DAY_END')
  @Get('date-policy/history')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Who changed which window, and when' })
  async datePolicyHistory() {
    return { history: await this.datePolicy.history() };
  }

  @Get('processes')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Get all day-end processes' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Day-end processes retrieved successfully',
  })
  // A bare GET with no query string crashed with 500 "Provided 'skip' value is not a number":
  // DefaultValuePipe + ParseIntPipe substitutes the default before parsing and gives a clean 400
  // for invalid input instead of reaching TypeORM as NaN.
  async getDayEndProcesses(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number,
  ) {
    // ES-916: page 0 / negative values used to reach TypeORM as a negative skip and came back as "Database Error";
    // limit was unbounded. Refuse bad paging with a plain 400 and cap the page size.
    if (page < 1) throw new BadRequestException('page must be 1 or more');
    if (limit < 1) throw new BadRequestException('limit must be 1 or more');
    if (limit > 100) throw new BadRequestException('limit must be 100 or less');
    return this.dayEndService.getDayEndProcesses(page, limit);
  }

  @Get('processes/:id')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Get day-end process by ID' })
  @ApiParam({ name: 'id', type: Number, description: 'Process ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Day-end process retrieved successfully',
    type: DayEndProcessResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Day-end process not found',
  })
  async getDayEndProcess(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<DayEndProcessResponseDto> {
    return this.dayEndService.getDayEndProcess(id);
  }

  @Get('processes/:id/summary')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Get day-end process summary' })
  @ApiParam({ name: 'id', type: Number, description: 'Process ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Day-end process summary retrieved successfully',
    type: DayEndSummaryDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Day-end process not found',
  })
  async getDayEndSummary(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<DayEndSummaryDto> {
    return this.dayEndService.getDayEndSummary(id);
  }

  @Get('processes/:id/interest-calculations')
  @Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.ACCOUNTANT)
  @RequirePermissions(UserPermission.DAY_END_OPERATIONS)
  @ApiOperation({ summary: 'Get interest calculation results for a day-end process' })
  @ApiParam({ name: 'id', type: Number, description: 'Process ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Interest calculation results retrieved successfully',
    type: [InterestCalculationResultDto],
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Day-end process not found',
  })
  async getInterestCalculationResults(
    @Param('id', ParseIntPipe) id: number,
  ): Promise<InterestCalculationResultDto[]> {
    return this.dayEndService.getInterestCalculationResults(id);
  }
}
