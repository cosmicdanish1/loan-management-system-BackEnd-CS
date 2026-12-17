import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { Controller, Get, Post, Body, Query, Logger } from '@nestjs/common';
import { wholeNumber, isoDate } from '../report/report-input';
import { CashBookService } from './cashbook.service';
import { 
  GetCashBookDto, 
  CashBookSummaryDto,
  CreateTransactionDto 
} from './dto/cashbook.dto';

@Controller('cashbook')
export class CashBookController {
  private readonly logger = new Logger(CashBookController.name);

  constructor(private readonly cashBookService: CashBookService) {}

  @Get('report')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getCashBookReport(@Query() dto: GetCashBookDto): Promise<{
    success: boolean;
    data: CashBookSummaryDto;
    message: string;
  }> {
    try {
      this.logger.log(`Generating cash book report for date: ${dto.date}`);
      
      const report = await this.cashBookService.getCashBookReport(dto);
      
      return {
        success: true,
        data: report,
        message: 'Cash book report generated successfully'
      };
    } catch (error) {
      this.logger.error('Error generating cash book report:', error);
      return {
        success: false,
        data: null,
        message: error.message || 'Failed to generate cash book report'
      };
    }
  }

  // ES-947: POST /cashbook/transaction was removed. It wrote one-sided ledger rows with no voucher, no Pass and no window.
  // Money enters the books only through vouchers (Receipt / Payment / Journal) that are passed in Pass Transactions.

  @Get('members/active')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getActiveMembers(): Promise<{
    success: boolean;
    data: any[];
    message: string;
  }> {
    try {
      const members = await this.cashBookService.getActiveMembers();
      
      return {
        success: true,
        data: members,
        message: 'Active members fetched successfully'
      };
    } catch (error) {
      this.logger.error('Error fetching active members:', error);
      return {
        success: false,
        data: [],
        message: error.message || 'Failed to fetch active members'
      };
    }
  }

  @Get('interest-rate')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getCurrentInterestRate(): Promise<{
    success: boolean;
    data: { rate: number };
    message: string;
  }> {
    try {
      const rate = await this.cashBookService.getCurrentInterestRate();
      
      return {
        success: true,
        data: { rate },
        message: 'Interest rate fetched successfully'
      };
    } catch (error) {
      this.logger.error('Error fetching interest rate:', error);
      return {
        success: false,
        data: { rate: 4.0 },
        message: error.message || 'Failed to fetch interest rate'
      };
    }
  }

  @Get('member/balance')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getMemberBalance(@Query('memberCode') memberCode: string): Promise<{
    success: boolean;
    data: { balance: number };
    message: string;
  }> {
    // ES-954: bad input is a 400 naming the field, not a 200 with balance 0
    wholeNumber(memberCode, 'memberCode');
    try {
      const balance = await this.cashBookService.getMemberBalance(memberCode);
      
      return {
        success: true,
        data: { balance },
        message: 'Member balance fetched successfully'
      };
    } catch (error) {
      this.logger.error('Error fetching member balance:', error);
      return {
        success: false,
        data: { balance: 0 },
        message: error.message || 'Failed to fetch member balance'
      };
    }
  }

  @Get('transactions')
  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
  async getTransactionsByDateRange(
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string
  ): Promise<{
    success: boolean;
    data: any[];
    message: string;
  }> {
    isoDate(startDate, 'startDate');
    isoDate(endDate, 'endDate');
    try {
      const transactions = await this.cashBookService.getTransactionsByDateRange(startDate, endDate);
      
      return {
        success: true,
        data: transactions,
        message: 'Transactions fetched successfully'
      };
    } catch (error) {
      this.logger.error('Error fetching transactions:', error);
      return {
        success: false,
        data: [],
        message: error.message || 'Failed to fetch transactions'
      };
    }
  }
}