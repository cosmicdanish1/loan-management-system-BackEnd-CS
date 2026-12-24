import { withDeadlockRetry } from '../../shared/utils/deadlock-retry';
import { ParseIdPipe, parseDateInput, parseAmountInput } from '../../../common/pipes/query-parse.pipes';
import { MemberNoPipe } from '../../member/pipes/member-no.pipe';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { BadRequestException, Body, Controller, Get, Param, Post, Req, UseGuards, ParseIntPipe } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RdRepaymentService } from '../services/rd-repayment.service';

interface RecordRdPaymentBody {
    installmentMonth: number;
    installmentYear: number;
    amount: number;
    paidDate?: string;
    narration?: string;
    recordedBy?: string;
}

@ApiTags('RD - Counter Repayment')
@Controller('rd/repayment')
@UseGuards(JwtAuthGuard)
export class RdRepaymentController {
    constructor(private readonly service: RdRepaymentService) { }

    @RequireMenuAction('RD_AC_OPENING', 'PASS_RD_AC', 'RD_INTEREST', 'RD_REPAYMENT', 'RD_WITHDRAWAL', 'RD_MEMBER_SETUP', 'FIN_YEAR_CLOSING', 'RD_STATEMENT', 'PREMATURE_RD_AC', 'MEMBER_COMPLETE_DETAIL') // ES-927
    @Get(':mbno/:yearcode/pending')
    @ApiOperation({ summary: "A member's 12 RD months for the financial year, with each one's current payment status" })
    async getPending(@Param('mbno', MemberNoPipe) mbno: string, @Param('yearcode', ParseIdPipe) yearcode: number) {
        // No manual {success,data} wrapper -- see rd-member-config.controller.ts's comment.
        return this.service.getPendingInstallments(mbno, yearcode);
    }

    @RequireMenuAction('RD_AC_OPENING', 'PASS_RD_AC', 'RD_INTEREST', 'RD_REPAYMENT', 'RD_WITHDRAWAL', 'RD_MEMBER_SETUP', 'FIN_YEAR_CLOSING', 'RD_STATEMENT', 'PREMATURE_RD_AC', 'MEMBER_COMPLETE_DETAIL') // ES-927
    @Get(':mbno/:yearcode/summary')
    @ApiOperation({ summary: "RD/CD balance, monthly amount, paid this year, locked amount and latest credits for the repayment screen" })
    async getSummary(@Param('mbno', MemberNoPipe) mbno: string, @Param('yearcode', ParseIdPipe) yearcode: number) {
        return this.service.getSummary(mbno, yearcode);
    }

    @RequireMenuAction('RD_REPAYMENT', 'RD_AC_OPENING', 'PASS_RD_AC') // ES-464, ES-997
    @Post(':mbno/:yearcode')
    @ApiOperation({ summary: "Record a member's RD/CD payment for one month at the counter — posts a CD voucher, the ledger legs and the cash book" })
    async recordPayment(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Param('yearcode', ParseIdPipe) yearcode: number,
        @Body() body: RecordRdPaymentBody,
        @Req() req: any,
    ) {
        // the acting user is the logged-in user, never a name sent in the body (ES-464)
        const recordedBy = String(req.user?.username || body.recordedBy || '').trim();
        if (!recordedBy) throw new BadRequestException('The logged-in user could not be identified.');
        const result = await withDeadlockRetry(() => this.service.recordPayment(
            mbno, yearcode, body.installmentMonth, body.installmentYear, parseAmountInput(body?.amount, 'amount'),
            body.paidDate ? parseDateInput(body.paidDate, 'paidDate') : new Date(),
            body.narration, recordedBy,
        ));
        return { ...result, message: `RD/CD payment recorded. Voucher ${result.voucherNo}.` };
    }
}
