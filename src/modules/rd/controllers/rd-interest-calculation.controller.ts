import { Controller, Get, Param, Query, UseGuards, ParseIntPipe } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { RdInterestCalculationService } from '../services/rd-interest-calculation.service';

@ApiTags('RD - Interest Calculation')
@Controller('rd/interest')
@UseGuards(JwtAuthGuard)
export class RdInterestCalculationController {
    constructor(private readonly service: RdInterestCalculationService) { }

    @RequireMenuAction('RD_INTEREST', 'FIN_YEAR_CLOSING') // ES-1021
    @Get(':mbno/:yearcode/preview')
    @ApiOperation({ summary: "Preview a member's RD installment + opening-balance interest for a financial year" })
    async preview(
        @Param('mbno') mbno: string,
        @Param('yearcode', ParseIntPipe) yearcode: number,
        @Query('overrideEligible') overrideEligible?: string,
    ) {
        const override = overrideEligible === undefined ? undefined : overrideEligible === 'true';
        // No manual {success,data} wrapper -- see rd-member-config.controller.ts's comment.
        return this.service.previewTotalInterest(mbno, yearcode, override);
    }
}
