import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { Controller, Get, Query, Logger } from '@nestjs/common';
import { ConsolidationService } from './consolidation.service';
import { 
  GetConsolidationDto
} from './dto/consolidation.dto';

@Controller('consolidation')
export class ConsolidationController {
  private readonly logger = new Logger(ConsolidationController.name);

  constructor(private readonly consolidationService: ConsolidationService) {}

  @RequireMenuAction('CONSOLIDATION_DAILY_AC') // ES-1171
  @Get('report')
  async getConsolidationReport(@Query() dto: GetConsolidationDto): Promise<{
    success: boolean;
    data: any;
    message: string;
  }> {
    this.logger.log(`Generating consolidation report for date: ${dto.date}, output: ${dto.outputType || 'screen'}`);
    
    const report = await this.consolidationService.getConsolidationReport(dto);
    
    return {
      success: true,
      data: report,
      message: 'Consolidation report generated successfully'
    };
  }
}