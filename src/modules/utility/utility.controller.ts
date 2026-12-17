import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { 
  Controller, 
  Get, 
  Post, 
  Query, 
  Body, 
  Param, 
  ParseIntPipe,
  UseGuards, ParseArrayPipe } from '@nestjs/common';
import { 
  ApiTags, 
  ApiOperation, 
  ApiResponse, 
  ApiBearerAuth,
  ApiQuery 
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../auth/entities/user.entity';
import { BadRequestException, Logger, Req } from '@nestjs/common';
import { UtilityService } from './utility.service';
import { SearchService } from './services/search.service';
import { BalanceService } from './services/balance.service';
import { DataConsistencyService } from './services/data-consistency.service';
import { DataCorrectionService } from './services/data-correction.service';
import { AlertBridge } from '../alerts/alert-bridge';
import { SystemHealthMonitoringService } from './services/system-health-monitoring.service';
import { 
  SearchFiltersDto, 
  GlobalSearchDto, 
  SearchResult, 
  GlobalSearchResult 
} from './dto/search.dto';
import { 
  MemberBalanceInquiryDto, 
  AccountStatementDto, 
  MemberBalance, 
  AccountBalance, 
  AccountStatement 
} from './dto/balance.dto';
import {
  OrphanedRecordFixDto,
  BalanceCorrectionRequestDto,
  RemoveDuplicatesDto,
  CorrectionResultDto,
  BulkCorrectionResultDto,
  SystemHealthMetricsDto,
  HealthAlertDto,
  PerformanceMetricsDto,
} from './dto/data-maintenance.dto';

/** ES-991: hours must be a whole number from 1 to 8760 (abc, -5, 0 gave an empty list before). */
function parseHours(hours?: string): number {
  if (hours === undefined || hours === '') return 24;
  if (!/^\d+$/.test(String(hours).trim())) throw new BadRequestException('hours must be a whole number from 1 to 8760');
  const n = parseInt(hours, 10);
  if (n < 1 || n > 8760) throw new BadRequestException('hours must be a whole number from 1 to 8760');
  return n;
}

@ApiTags('Utilities')
@Controller('utilities')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class UtilityController {
  private readonly dcLogger = new Logger('DataCorrection');

  /** ES-301: bulk data changes need an administrator, ?confirm=true and a written ?reason=; every run is logged. */
  private confirmDataCorrection(op: string, confirm: string | undefined, reason: string | undefined, req: any): void {
    if (String(confirm).toLowerCase() !== 'true' || !reason || reason.trim().length < 5) {
      throw new BadRequestException(`data-correction/${op} changes data in bulk. Review GET /utilities/data-consistency/check first, then repeat the call with ?confirm=true&reason=<why, at least 5 characters>.`);
    }
    AlertBridge.get()?.criticalAction({ by: req?.user?.username, action: 'Bulk data correction', detail: op });
    this.dcLogger.warn(`data-correction/${op} run by ${req?.user?.username || 'unknown'} - reason: ${reason.trim()}`);
  }

  constructor(
    private readonly utilityService: UtilityService,
    private readonly searchService: SearchService,
    private readonly balanceService: BalanceService,
    private readonly dataConsistencyService: DataConsistencyService,
    private readonly dataCorrectionService: DataCorrectionService,
    private readonly systemHealthMonitoringService: SystemHealthMonitoringService,
  ) {}

  // Search Endpoints
  @Get('search/global')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Global search across all entities' })
  @ApiResponse({ status: 200, description: 'Search results returned successfully' })
  async globalSearch(@Query() searchDto: GlobalSearchDto): Promise<GlobalSearchResult> {
    return this.searchService.globalSearch(searchDto);
  }

  @Get('search/members')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Search members with filters' })
  @ApiResponse({ status: 200, description: 'Member search results returned successfully' })
  async searchMembers(@Query() filters: SearchFiltersDto): Promise<SearchResult<any>> {
    return this.searchService.searchMembers(filters);
  }

  @Get('search/loans')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Search loan accounts with filters' })
  @ApiResponse({ status: 200, description: 'Loan search results returned successfully' })
  async searchLoans(@Query() filters: SearchFiltersDto): Promise<SearchResult<any>> {
    return this.searchService.searchLoans(filters);
  }

  // ES-940: GET /utilities/search/deposits lives in UtilitiesController (memberNo + type, reads fdmaster). A second copy here
  // used to win and answered from empty ORM tables, so it was removed.

  @Get('search/transactions')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Search transactions with filters' })
  @ApiResponse({ status: 200, description: 'Transaction search results returned successfully' })
  async searchTransactions(@Query() filters: SearchFiltersDto): Promise<SearchResult<any>> {
    return this.searchService.searchTransactions(filters);
  }

  // Balance Inquiry Endpoints
  @Get('balance/member/:memberId')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Get member balance inquiry' })
  @ApiResponse({ status: 200, description: 'Member balance returned successfully' })
  @ApiQuery({ name: 'asOfDate', required: false, description: 'Balance as of date (YYYY-MM-DD)' })
  async getMemberBalance(
    @Param('memberId', ParseIntPipe) memberId: number,
    @Query('asOfDate') asOfDate?: string,
  ): Promise<MemberBalance> {
    return this.balanceService.getMemberBalance({ memberId, asOfDate });
  }

  @Get('balance/account/:accountType/:accountId')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Get account balance' })
  @ApiResponse({ status: 200, description: 'Account balance returned successfully' })
  async getAccountBalance(
    @Param('accountType') accountType: string,
    @Param('accountId', ParseIntPipe) accountId: number,
  ): Promise<AccountBalance> {
    return this.balanceService.getAccountBalance(accountType, accountId);
  }

  @Get('balance/member/:memberId/accounts')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Get all account balances for a member' })
  @ApiResponse({ status: 200, description: 'Member account balances returned successfully' })
  async getMemberAccountBalances(@Param('memberId', ParseIntPipe) memberId: number) {
    return this.balanceService.getMemberAccountBalances(memberId);
  }

  @Get('balance/member/:memberId/realtime')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Get real-time member balance' })
  @ApiResponse({ status: 200, description: 'Real-time balance returned successfully' })
  async getRealtimeBalance(@Param('memberId', ParseIntPipe) memberId: number): Promise<MemberBalance> {
    return this.balanceService.getRealtimeBalance(memberId);
  }

  // Account Statement Endpoints
  @Post('statement/generate')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Generate account statement' })
  @ApiResponse({ status: 200, description: 'Account statement generated successfully' })
  async generateAccountStatement(@Body() statementDto: AccountStatementDto): Promise<AccountStatement> {
    return this.balanceService.generateAccountStatement(statementDto);
  }

  @Get('statement/member/:memberId')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  @ApiOperation({ summary: 'Generate member statement for date range' })
  @ApiResponse({ status: 200, description: 'Member statement generated successfully' })
  @ApiQuery({ name: 'fromDate', required: true, description: 'From date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'toDate', required: true, description: 'To date (YYYY-MM-DD)' })
  @ApiQuery({ name: 'accountType', required: false, description: 'Account type filter' })
  @ApiQuery({ name: 'accountId', required: false, description: 'Account ID filter' })
  @ApiQuery({ name: 'includeClosed', required: false, description: 'Include closed accounts' })
  async getMemberStatement(
    @Param('memberId', ParseIntPipe) memberId: number,
    @Query('fromDate') fromDate: string,
    @Query('toDate') toDate: string,
    @Query('accountType') accountType?: string,
    @Query('accountId') accountId?: string,
    @Query('includeClosed') includeClosed?: string,
  ): Promise<AccountStatement> {
    const statementDto: AccountStatementDto = {
      memberId,
      fromDate,
      toDate,
      accountType,
      accountId: accountId ? parseInt(accountId) : undefined,
      includeClosed: includeClosed === 'true',
    };
    return this.balanceService.generateAccountStatement(statementDto);
  }

  // Data Consistency Check Endpoints
  @Get('data-consistency/check')
  @ApiOperation({ summary: 'Run comprehensive data consistency checks' })
  @ApiResponse({ status: 200, description: 'Data consistency check completed successfully' })
  async runConsistencyChecks() {
    return this.dataConsistencyService.runConsistencyChecks();
  }

  // Data Correction Endpoints
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/auto-fix')
  @ApiOperation({ summary: 'Auto-fix consistency issues' })
  @ApiResponse({ status: 200, description: 'Auto-fix completed successfully', type: BulkCorrectionResultDto })
  async autoFixConsistencyIssues(@Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<BulkCorrectionResultDto> {
    this.confirmDataCorrection('auto-fix', confirm, reason, req);
    return this.dataCorrectionService.autoFixConsistencyIssues();
  }

  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/orphaned-records')
  @ApiOperation({ summary: 'Fix orphaned records' })
  @ApiResponse({ status: 200, description: 'Orphaned records fixed successfully', type: CorrectionResultDto })
  async fixOrphanedRecords(@Body(new ParseArrayPipe({ items: OrphanedRecordFixDto })) fixes: OrphanedRecordFixDto[], @Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<CorrectionResultDto> {
    this.confirmDataCorrection('orphaned-records', confirm, reason, req);
    return this.dataCorrectionService.fixOrphanedRecords(fixes);
  }

  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/balance-discrepancies')
  @ApiOperation({ summary: 'Correct balance discrepancies' })
  @ApiResponse({ status: 200, description: 'Balance discrepancies corrected successfully', type: CorrectionResultDto })
  async correctBalanceDiscrepancies(@Body(new ParseArrayPipe({ items: BalanceCorrectionRequestDto })) corrections: BalanceCorrectionRequestDto[], @Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<CorrectionResultDto> {
    this.confirmDataCorrection('balance-discrepancies', confirm, reason, req);
    return this.dataCorrectionService.correctBalanceDiscrepancies(corrections);
  }

  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/remove-duplicates')
  @ApiOperation({ summary: 'Remove duplicate records' })
  @ApiResponse({ status: 200, description: 'Duplicate records removed successfully', type: CorrectionResultDto })
  async removeDuplicateRecords(@Body() removeDto: RemoveDuplicatesDto, @Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<CorrectionResultDto> {
    this.confirmDataCorrection('remove-duplicates', confirm, reason, req);
    return this.dataCorrectionService.removeDuplicateRecords(
      removeDto.recordType,
      removeDto.keepStrategy,
      removeDto.manualKeepIds,
    );
  }

  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/fix-integrity')
  @ApiOperation({ summary: 'Fix data integrity issues' })
  @ApiResponse({ status: 200, description: 'Data integrity issues fixed successfully', type: CorrectionResultDto })
  async fixDataIntegrityIssues(@Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<CorrectionResultDto> {
    this.confirmDataCorrection('fix-integrity', confirm, reason, req);
    return this.dataCorrectionService.fixDataIntegrityIssues();
  }

  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('data-correction/recalculate-balances')
  @ApiOperation({ summary: 'Recalculate all balances' })
  @ApiResponse({ status: 200, description: 'All balances recalculated successfully', type: CorrectionResultDto })
  async recalculateAllBalances(@Query('confirm') confirm?: string, @Query('reason') reason?: string, @Req() req?: any): Promise<CorrectionResultDto> {
    this.confirmDataCorrection('recalculate-balances', confirm, reason, req);
    return this.dataCorrectionService.recalculateAllBalances();
  }

  // System Health Monitoring Endpoints
  @Get('health/status')
  @ApiOperation({ summary: 'Get current system health status' })
  @ApiResponse({ status: 200, description: 'System health status returned successfully', type: SystemHealthMetricsDto })
  async getCurrentHealthStatus(): Promise<SystemHealthMetricsDto> {
    return this.systemHealthMonitoringService.getCurrentHealthStatus();
  }

  @Get('health/history')
  @ApiOperation({ summary: 'Get system health history' })
  @ApiResponse({ status: 200, description: 'System health history returned successfully', type: [SystemHealthMetricsDto] })
  @ApiQuery({ name: 'hours', required: false, description: 'Number of hours to look back (default: 24)' })
  async getHealthHistory(@Query('hours') hours?: string): Promise<SystemHealthMetricsDto[]> {
    const hoursNum = parseHours(hours);
    return this.systemHealthMonitoringService.getHealthHistory(hoursNum);
  }

  @Get('health/alerts')
  @ApiOperation({ summary: 'Get active health alerts' })
  @ApiResponse({ status: 200, description: 'Active health alerts returned successfully', type: [HealthAlertDto] })
  async getActiveAlerts(): Promise<HealthAlertDto[]> {
    return this.systemHealthMonitoringService.getActiveAlerts();
  }

  @Get('health/alerts/all')
  @ApiOperation({ summary: 'Get all health alerts' })
  @ApiResponse({ status: 200, description: 'All health alerts returned successfully', type: [HealthAlertDto] })
  @ApiQuery({ name: 'hours', required: false, description: 'Number of hours to look back (default: 24)' })
  async getAllAlerts(@Query('hours') hours?: string): Promise<HealthAlertDto[]> {
    const hoursNum = parseHours(hours);
    return this.systemHealthMonitoringService.getAllAlerts(hoursNum);
  }

  // ES-765: resolving a health alert is administrator-only (the alert feed is what tells the admins something is wrong)
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @Post('health/alerts/:alertId/resolve')
  @ApiOperation({ summary: 'Resolve a health alert' })
  @ApiResponse({ status: 200, description: 'Health alert resolved successfully' })
  async resolveAlert(@Param('alertId') alertId: string) {
    const resolved = this.systemHealthMonitoringService.resolveAlert(alertId);
    return { success: resolved, message: resolved ? 'Alert resolved' : 'Alert not found or already resolved' };
  }

  @Get('health/performance')
  @ApiOperation({ summary: 'Get performance metrics' })
  @ApiResponse({ status: 200, description: 'Performance metrics returned successfully', type: [PerformanceMetricsDto] })
  async getPerformanceMetrics(): Promise<PerformanceMetricsDto[]> {
    return this.systemHealthMonitoringService.getPerformanceMetrics();
  }

  @Get('health/diagnostics')
  @ApiOperation({ summary: 'Run comprehensive system diagnostics' })
  @ApiResponse({ status: 200, description: 'System diagnostics completed successfully' })
  async runSystemDiagnostics() {
    return this.systemHealthMonitoringService.runSystemDiagnostics();
  }

  // Legacy endpoint
  @Get()
  async findAll() {
    return { 
      message: 'Utility services available',
      endpoints: {
        search: '/utilities/search/*',
        balance: '/utilities/balance/*',
        statement: '/utilities/statement/*',
        interestRates: '/utilities/interest-rates/*',
        dataConsistency: '/utilities/data-consistency/*',
        dataCorrection: '/utilities/data-correction/*',
        health: '/utilities/health/*'
      }
    };
  }
}
