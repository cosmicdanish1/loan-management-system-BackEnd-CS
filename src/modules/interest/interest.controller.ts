import { withDeadlockRetry } from '../shared/utils/deadlock-retry';
import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { InterestService, YearlyFundStatus } from './interest.service';
import {
  UpdateSavingInterestDto,
  InterestRunSummaryDto,
  InterestHistoryDto,
} from './dto';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';

@ApiTags('Interest Management')
@Controller('interest')
@ApiBearerAuth()
export class InterestController {
  constructor(private readonly interestService: InterestService) { }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST')
  @Post('update-saving-interest')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Calculate and update saving interest for all eligible members' })
  @ApiResponse({
    status: 200,
    description: 'Interest calculation completed successfully',
    type: InterestRunSummaryDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid parameters or interest already calculated for period',
  })
  async updateSavingInterest(
    @Body() dto: UpdateSavingInterestDto,
  ): Promise<InterestRunSummaryDto> {
    return withDeadlockRetry(() => this.interestService.updateSavingInterest(dto));
  }

  // ES-866: undo a wrong interest run (contra voucher + audit row); the period can then be run again
  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST')
  @Post('reverse-run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reverse a posted interest run (contra entries, reason required)' })
  async reverseRun(
    @Body() body: { interestId?: number | string; voucherNumber?: string; reason?: string },
    @Req() req: any,
  ) {
    return this.interestService.reverseInterestRun(body ?? {}, req?.user?.username || 'SYSTEM');
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST') // ES-1004
  @Post('preview-calculation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview interest calculation without saving to database' })
  @ApiResponse({
    status: 200,
    description: 'Interest calculation preview generated successfully',
    type: InterestRunSummaryDto,
  })
  async previewInterestCalculation(
    @Body() dto: UpdateSavingInterestDto,
  ): Promise<InterestRunSummaryDto> {
    return this.interestService.previewInterestCalculation(dto);
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST') // ES-1004
  @Post('preview-yearly-fund')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview yearly fund (Interest, Dividend, Insurance) calculation' })
  @ApiResponse({
    status: 200,
    description: 'Yearly fund preview generated successfully',
    type: InterestRunSummaryDto,
  })
  async previewYearlyFund(
    @Body() dto: UpdateSavingInterestDto,
  ): Promise<InterestRunSummaryDto> {
    // ES-1040: the preview recomputes the whole RD/CD book (about a minute). Identical requests that arrive together share one
    // run, and an identical result is reused for 60 seconds, so three users no longer triple the load.
    const key = JSON.stringify(dto ?? {});
    const hit = InterestController.previewCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;
    const promise = this.interestService.processYearlyFundProcess(dto, true);
    InterestController.previewCache.set(key, { promise, expires: Date.now() + 60_000 });
    promise.catch(() => InterestController.previewCache.delete(key));
    return promise;
  }

  private static readonly previewCache = new Map<string, { promise: Promise<InterestRunSummaryDto>; expires: number }>();

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST')
  @Post('process-yearly-fund')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Process yearly fund calculation and post to ledger' })
  @ApiResponse({
    status: 200,
    description: 'Yearly fund processed successfully',
    type: InterestRunSummaryDto,
  })
  async processYearlyFund(
    @Body() dto: UpdateSavingInterestDto,
    @Req() req: any,
  ): Promise<InterestRunSummaryDto> {
    return this.interestService.runYearlyFund(dto, req?.user?.username || 'SYSTEM');
  }

  // ES-1301: the same posting in the background. The answer comes at once; the window asks process-yearly-fund/status for progress.
  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST')
  @Post('process-yearly-fund/start')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start the yearly fund posting in the background' })
  async startYearlyFund(@Body() dto: UpdateSavingInterestDto, @Req() req: any): Promise<YearlyFundStatus> {
    return this.interestService.startYearlyFund(dto, req?.user?.username || 'SYSTEM');
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST')
  @Get('process-yearly-fund/status')
  @ApiOperation({ summary: 'Progress and result of the yearly fund posting' })
  yearlyFundStatus(): YearlyFundStatus {
    return this.interestService.yearlyFundStatus();
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST') // ES-1004
  @Post('validate-parameters')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate interest calculation parameters' })
  @ApiResponse({
    status: 200,
    description: 'Parameter validation result',
  })
  async validateParameters(
    @Body() dto: UpdateSavingInterestDto,
  ): Promise<{ valid: boolean; message: string; eligibleMembers?: number }> {
    return this.interestService.validateInterestParameters(dto);
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST') // ES-1004
  @Get('history')
  @ApiOperation({ summary: 'Get interest calculation history' })
  @ApiResponse({
    status: 200,
    description: 'Interest calculation history retrieved successfully',
    type: [InterestHistoryDto],
  })
  async getInterestHistory(): Promise<InterestHistoryDto[]> {
    return this.interestService.getInterestHistory();
  }

  @RequireMenuAction('UPDATE_SAVING_INTT', 'INTEREST_CALC', 'INTEREST_CALC_POST') // ES-1004
  @Get('current-rate')
  @ApiOperation({ summary: 'Get current interest rate for savings accounts' })
  @ApiResponse({
    status: 200,
    description: 'Current interest rate retrieved successfully',
  })
  async getCurrentInterestRate(): Promise<{ rate: number }> {
    const rate = await this.interestService.getCurrentInterestRate();
    return { rate };
  }
}