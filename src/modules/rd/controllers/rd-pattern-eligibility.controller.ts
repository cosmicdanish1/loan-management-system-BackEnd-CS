import { MemberNoPipe } from '../../member/pipes/member-no.pipe';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { ParseIdPipe } from '../../../common/pipes/query-parse.pipes';
import { Controller, Get, Param, UseGuards, ParseIntPipe } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RdInterestCalculationService } from '../services/rd-interest-calculation.service';

@ApiTags('RD - Payment Pattern Eligibility')
@Controller('rd/pattern')
@UseGuards(JwtAuthGuard)
export class RdPatternEligibilityController {
    constructor(private readonly service: RdInterestCalculationService) { }

    @RequireMenuAction('RD_AC_OPENING', 'PASS_RD_AC', 'RD_INTEREST', 'RD_REPAYMENT', 'RD_WITHDRAWAL', 'RD_MEMBER_SETUP', 'FIN_YEAR_CLOSING', 'RD_STATEMENT', 'PREMATURE_RD_AC', 'MEMBER_COMPLETE_DETAIL') // ES-927
    @Get(':mbno/:yearcode')
    @ApiOperation({ summary: "Preview a member's RD payment-pattern eligibility for a financial year" })
    async evaluate(@Param('mbno', MemberNoPipe) mbno: string, @Param('yearcode', ParseIdPipe) yearcode: number) {
        // No manual {success,data} wrapper -- the global TransformInterceptor
        // already adds one; see rd-member-config.controller.ts's comment.
        return this.service.patternForScreen(mbno, yearcode);
    }
}
