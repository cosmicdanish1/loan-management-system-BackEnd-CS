import {
    BadRequestException,
    Controller,
    Get,
    Post,
    Delete,
    Body,
    Param,
    Req,
    Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { VoucherService, PassTransactionService } from './services-v2';
import { RequireAuthCode } from '../auth/twofa/require-auth-code';
import { RequireSeparateApprover } from '../auth/guards/pass-authority.guard';
import { RequirePassAuthority } from '../auth/guards/pass-authority.guard';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';

export const REVERSAL_REASON_MIN = 5;
export const REVERSAL_REASON_MAX = 500;

/**
 * ES-762: a reversal always carries a reason in the audit trail (voucher_reversal_audit.reason).
 * A missing, blank, non-text or too short reason is a 400 before anything is touched.
 */
export function requireReversalReason(raw: unknown, action = 'reverse a posted voucher'): string {
    const reason = typeof raw === 'string' ? raw.trim() : '';
    if (reason.length < REVERSAL_REASON_MIN) {
        throw new BadRequestException(`A reason of at least ${REVERSAL_REASON_MIN} characters is required to ${action}.`);
    }
    if (reason.length > REVERSAL_REASON_MAX) {
        throw new BadRequestException(`The reason can have at most ${REVERSAL_REASON_MAX} characters (this one has ${reason.length}).`);
    }
    return reason;
}

/**
 * Transaction V2 Controller - Restructured endpoints using separated services.
 * 
 * @version 2.0 - Part of backend restructuring
 * 
 * All routes are prefixed with /v2/transactions to run alongside original routes.
 * After migration is complete, these will replace the original routes.
 */
@ApiTags('Transactions')
@Controller('transactions')
export class TransactionV2Controller {
    constructor(
        private readonly voucherService: VoucherService,
        private readonly passTransactionService: PassTransactionService,
    ) { }

    // ==================== Voucher Operations ====================

    @RequireMenuAction('RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT') // ES-464
    @Post('voucher')
    @ApiOperation({ summary: 'Create a generic voucher (Payment/Receipt/Journal)' })
    @ApiResponse({ status: 201, description: 'Voucher created successfully' })
    async createVoucher(@Body() voucherData: any, @Req() req: any) {
        // the voucher is recorded under the signed-in user, never a name sent in the body (ES-413)
        return this.voucherService.createVoucher({ ...voucherData, createdBy: req?.user?.username || 'SYSTEM' });
    }

    @RequireMenuAction('LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT') // ES-464
    @Post('loan-voucher')
    @ApiOperation({ summary: 'Generate a loan disbursement voucher' })
    @ApiResponse({ status: 201, description: 'Loan voucher generated successfully' })
    async generateLoanVoucher(@Body() voucherData: any, @Req() req: any) {
        // ES-464: the voucher is recorded under the signed-in user (token), never a name sent in the body
        return this.voucherService.generateLoanVoucher({ ...(voucherData ?? {}), createdBy: req?.user?.username || 'SYSTEM' });
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('vouchers/pending')
    @ApiOperation({ summary: 'Get all pending vouchers' })
    async getPendingVouchers() {
        return this.voucherService.getPendingVouchers();
    }

    @RequireMenuAction('PASS_TRANSACTIONS')
    @Get('vouchers/rejected')
    @ApiOperation({ summary: 'Vouchers rejected in Pass Transactions (ES-635), newest first' })
    async getRejectedVouchers(@Query('limit') limit?: string) {
        return this.voucherService.getRejectedVouchers(limit ? Number(limit) : 200);
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('voucher/:voucherNo')
    @ApiOperation({ summary: 'Get voucher details by number' })
    async getVoucherDetails(@Param('voucherNo') voucherNo: string) {
        return this.voucherService.getVoucherDetails(voucherNo);
    }

    @RequireMenuAction('RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'PASS_TRANSACTIONS') // ES-464
    @Delete('voucher/:voucherNo')
    @RequirePassAuthority() // rejecting a pending voucher is part of the pass decision (ES-362)
    @ApiOperation({ summary: 'Reject a pending voucher (ES-635): kept as REJECTED with who/when/why, staged lines removed, nothing posted' })
    @ApiResponse({ status: 200, description: 'Voucher deleted successfully' })
    async deleteVoucher(@Param('voucherNo') voucherNo: string, @Req() req: any, @Query('reason') reason?: string) {
        // ES-822: like Reverse (ES-762), a rejection always carries a reason
        return this.voucherService.deleteVoucher(voucherNo, req?.user?.username || 'system', requireReversalReason(reason, 'reject a pending voucher'));
    }

    // ==================== Pass Transaction Operations ====================

    // ES-116: each switch (all vouchers / re-agreement only) is independent; one code covers both.
    @RequireMenuAction('PASS_TRANSACTIONS')
    @Post('pass/:voucherNo')
    @RequirePassAuthority() // ES-362
    @RequireSeparateApprover() // ES-823: the maker cannot pass their own voucher
    @RequireAuthCode('pass_transactions', async (req, tf) => (await tf.isReagreementVoucher(req.params.voucherNo)) ? 'reagreement_pass' : null)
    @ApiOperation({ summary: 'Pass transaction - final posting to ledger and cashbook' })
    @ApiResponse({ status: 200, description: 'Transaction passed successfully' })
    async passTransaction(
        @Param('voucherNo') voucherNo: string,
        @Req() req: any,
    ) {
        // ES-464: the posting user is the signed-in user (token), never a name sent in the body
        return this.passTransactionService.passTransaction(voucherNo, req?.user?.username || 'system');
    }

    @RequireMenuAction('PASS_TRANSACTIONS')
    @Post('reverse/:voucherNo')
    @RequirePassAuthority() // ES-362
    @RequireSeparateApprover() // ES-823: the maker cannot reverse their own voucher
    @RequireAuthCode('reverse_transactions')
    @ApiOperation({ summary: 'Reverse a posted transaction' })
    @ApiResponse({ status: 200, description: 'Transaction reversed successfully' })
    @ApiResponse({ status: 400, description: 'The reason is missing or shorter than 5 characters' })
    async reverseTransaction(
        @Param('voucherNo') voucherNo: string,
        @Req() req: any,
    ) {
        return this.passTransactionService.reverseTransaction(voucherNo, req?.user?.username || 'system', requireReversalReason(req?.body?.reason));
    }
}
