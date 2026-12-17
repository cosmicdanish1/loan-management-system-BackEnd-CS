import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { Controller, Get, Post, Query, Body, Logger } from '@nestjs/common';
import { DayBookService } from './daybook.service';
import { 
  GetDayBookDto, 
  DayBookSummaryDto,
  DayBookGroupedDto,
  InterestCalculationDto,
  InterestPaymentDto 
} from './dto/daybook.dto';

@Controller('daybook')
export class DayBookController {
  private readonly logger = new Logger(DayBookController.name);

  constructor(private readonly dayBookService: DayBookService) {}

  @Get('report')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getDayBookReport(@Query() dto: GetDayBookDto): Promise<{
    success: boolean;
    data: DayBookSummaryDto | DayBookGroupedDto;
    message: string;
  }> {
    this.logger.log(`Generating day book report for date: ${dto.date}, filter: ${dto.filterType || 'all'}`);
    
    // The all-heads Day-Book is a grouped journal; the SB / CD day books are flat, account-scoped lists.
    const report = !dto.filterType || dto.filterType === 'all'
      ? await this.dayBookService.getDayBookGroupedReport(dto)
      : await this.dayBookService.getDayBookReport(dto);
    
    return {
      success: true,
      data: report,
      message: 'Day book report generated successfully'
    };
  }

  @Get('report/sb')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getDayBookSBReport(@Query() dto: GetDayBookDto): Promise<{
    success: boolean;
    data: any;
    message: string;
  }> {
    this.logger.log(`Generating day book SB report for date: ${dto.date}`);

    // The SB day book has its own shape: deposits and withdrawals split into cash and transfer.
    const report = await this.dayBookService.getDayBookSBReport(dto.date);

    return {
      success: true,
      data: report,
      message: 'Day book SB report generated successfully'
    };
  }

  @Get('active-members')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getActiveMembersWithSavings(): Promise<any[]> {
    this.logger.log('Fetching active members with savings accounts');

    // No manual {success,data} wrapper -- the global TransformInterceptor
    // already wraps every controller return value; wrapping again here
    // double-nested the payload, so the frontend's `Array.isArray(res.data)`
    // check always saw {success,data,message} instead of a real array.
    return this.dayBookService.getActiveMembersWithSavings();
  }

  @Post('calculate-interest')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async calculateInterest(@Body() dto: InterestCalculationDto): Promise<{
    success: boolean;
    data: any;
    message: string;
  }> {
    this.logger.log(`Calculating interest for member: ${dto.memberCode}`);
    
    const calculation = await this.dayBookService.calculateMemberInterest(dto);
    
    return {
      success: true,
      data: calculation,
      message: 'Interest calculated successfully'
    };
  }

  // ES-947: POST /daybook/pay-interest was removed (one-sided ledger rows, no voucher / Pass / window, no screen used it).

  @Get('interest-rate')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getCurrentInterestRate(): Promise<{
    success: boolean;
    data: { rate: number };
    message: string;
  }> {
    const rate = await this.dayBookService.getCurrentInterestRate();
    
    return {
      success: true,
      data: { rate },
      message: 'Current interest rate retrieved successfully'
    };
  }
}