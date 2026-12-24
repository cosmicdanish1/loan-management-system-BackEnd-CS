import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { MemberNoPipe } from '../member/pipes/member-no.pipe';
import {
    Controller,
    Get,
    Post,
    Patch,
    Body,
    Param,
    Query,
    Req,
    BadRequestException,
    HttpCode,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { parseSafeDate } from '../shared/utils/date-utils';

/** ES-816: an empty date stays undefined so the service uses the Day-End working date, not the PC clock */
const optionalDate = (v: any): Date | undefined => (v === undefined || v === null || String(v).trim() === '' ? undefined : parseSafeDate(v));
import { RequireAuthCode } from '../auth/twofa/require-auth-code';
import {
    LoanApplicationService,
    LoanSanctionService,
    LoanSuretyService,
    LoanQueryService,
    LoanRepaymentService,
    LoanMonthEndService,
    LoanPositionService,
    LoanEligibilityService,
} from './services-v2';
import { LoanEarlyClosureHoldService } from './services-v2/early-closure/loan-early-closure-hold.service';
import { LoanRepaymentHoldService } from './services-v2/repayment-hold/loan-repayment-hold.service';

/** ES-927: windows whose users may read a member's loan figures (a Calculator-only user may not). */
const LOAN_READ_RIGHTS = ['LOAN_APP', 'CHANGE_LOAN_SURETY', 'LOAN_REPAYMENT', 'LOAN_PAYMENT', 'LOAN_EARLY_CLOSURE', 'EMI_CHART', 'LOAN_ENTRY', 'MEMBER_LOAN_DETAIL', 'MEMBER_LOAN_LEDGER', 'LOAN_ACCOUNT_STATEMENT', 'NEW_LOAN_DISBURSED', 'MEMBER_BALANCE', 'PASS_TRANSACTIONS', 'RECEIPT_PAYMENT', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'MEMBER_COMPLETE_DETAIL', 'DAY_END', 'SAAKH_SCORE', 'FIND'];

/**
 * Loan V2 Controller - Restructured endpoints using separated services.
 * 
 * @version 2.0 - Part of backend restructuring
 * 
 * All routes are prefixed with /v2/loans to run alongside original routes.
 * After migration is complete, these will replace the original routes.
 */
@ApiTags('Loans')
@Controller('loans')
export class LoanV2Controller {
    constructor(
        private readonly loanApplicationService: LoanApplicationService,
        private readonly loanSanctionService: LoanSanctionService,
        private readonly loanSuretyService: LoanSuretyService,
        private readonly loanQueryService: LoanQueryService,
        private readonly loanRepaymentService: LoanRepaymentService,
        private readonly loanMonthEndService: LoanMonthEndService,
        private readonly loanPositionService: LoanPositionService,
        private readonly loanEligibilityService: LoanEligibilityService,
        private readonly earlyClosureHold: LoanEarlyClosureHoldService,
        private readonly repaymentHold: LoanRepaymentHoldService,
    ) { }

    // ==================== Application Operations ====================

    @Get('eligibility/:memberNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({
        summary: 'Loan eligibility for a member, loan type and amount (read-only)',
        description: 'Same check the application save enforces. For Loan Against RD (ELN) it also returns the ' +
            "member's total / locked / free RD and the largest loan they can take; amount may be 0 to just read the limit.",
    })
    async getLoanEligibility(
        @Param('memberNo') memberNo: string,
        @Query('amount') amount?: string,
        @Query('loanType') loanType?: string,
        @Query('caseNo') caseNo?: string,
    ) {
        const parsed = Number(amount);
        // ES-455: the screen shows the same limit the application save enforces, so it counts loans sanctioned but not paid out
        return this.loanEligibilityService.checkEligibilityForPanel(
            memberNo,
            Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
            loanType,
            { countSanctionedNotPaid: true, ...(caseNo ? { excludeCaseNo: caseNo } : {}) },
        );
    }

    @Get('cases')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all loan cases for processing' })
    async getAllLoanCases() {
        return this.loanApplicationService.getAllLoanCases();
    }

    @Get('member/:memberNo/cases')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan cases for a specific member' })
    async getMemberLoanCases(@Param('memberNo') memberNo: string) {
        return this.loanApplicationService.getMemberLoanCases(memberNo);
    }

    @Get('member/:memberNo/pending')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get pending loans for a specific member' })
    async getMemberPendingLoans(@Param('memberNo') memberNo: string) {
        return this.loanApplicationService.getMemberPendingLoans(memberNo);
    }

    @RequireMenuAction('LOAN_APP') // ES-464
    @Post('loan-application')
    @ApiOperation({ summary: 'Save a new loan application' })
    async saveLoanApplication(@Body() loanData: any, @Req() req: any) {
        // ES-800: the user is needed to check the right to override a retired borrower
        return this.loanApplicationService.saveLoanApplication(loanData, req?.user);
    }

    @Get('generate/loan-case-number')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Generate next sequential loan case number' })
    async generateLoanCaseNumber() {
        const loanCaseNo = await this.loanApplicationService.generateNextLoanCaseNo();
        return { loanCaseNo };
    }

    // ==================== Sanction Operations ====================

    @Get('sanctioned')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all sanctioned loan cases ready for disbursement' })
    async getSanctionedLoanCases() {
        return this.loanSanctionService.getSanctionedLoanCases();
    }

    @Get('rate-defaults')
    @ApiOperation({ summary: 'Interest / penal rate a loan type gets from Business Rules (shown on the Sanction screen)' })
    async getRateDefaults(@Query('loanType') loanType: string) {
        if (!loanType) throw new BadRequestException('loanType is required');
        return this.loanSanctionService.getRateDefaults(loanType);
    }

    @Post('sanction-preview/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Real monthly installment and total interest for a pending case at a given amount / tenure / rate' })
    async previewSanction(@Param('caseNo') caseNo: string, @Body() body: { sanctionedAmount: number; noOfInstallments: number; rate?: number }) {
        return this.loanSanctionService.previewSanction(caseNo, body?.sanctionedAmount, body?.noOfInstallments, body?.rate);
    }

    @Get('case/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan details by case number' })
    async getLoanDetailsByCaseNo(@Param('caseNo') caseNo: string) {
        return this.loanSanctionService.getLoanDetailsByCaseNo(caseNo);
    }

    @RequireMenuAction('LOAN_APP', 'LOAN_ENTRY') // ES-464
    @Patch('sanction/:caseNo')
    @ApiOperation({ summary: 'Update loan with sanction details' })
    async updateLoanSanction(
        @Param('caseNo') caseNo: string,
        @Body() sanctionData: any,
        @Req() req: any,
    ) {
        // ES-506: the acting user for the audit of a rate exception comes from the login token, not the body
        return this.loanSanctionService.updateLoanSanction(caseNo, sanctionData, req?.user?.username || 'system');
    }

    // ==================== Surety Operations ⭐ ====================

    @RequireMenuAction('CHANGE_LOAN_SURETY', 'LOAN_APP') // ES-464
    @Patch('surety/:caseNo')
    @ApiOperation({ summary: 'Change loan sureties (guarantors)' })
    @ApiResponse({ status: 200, description: 'Sureties updated successfully' })
    async changeLoanSurety(
        @Param('caseNo') caseNo: string,
        @Body() suretyData: { surety1: string; surety2?: string }
    ) {
        return this.loanSuretyService.changeLoanSurety(caseNo, suretyData);
    }

    // NOTE: validate/:memberNo MUST be declared BEFORE surety/:caseNo (which is a PATCH, not GET)
    // and also before any GET surety/:caseNo to avoid NestJS route shadowing.
    @Get('surety/validate/:memberNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Validate if a member can be a surety' })
    async validateSurety(@Param('memberNo') memberNo: string) {
        return this.loanSuretyService.validateSurety(memberNo);
    }

    @Get('surety/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get current sureties for a loan case' })
    async getLoanSureties(@Param('caseNo') caseNo: string, @Query('memberNo') memberNo?: string) {
        return this.loanSuretyService.getLoanSureties(caseNo, memberNo); // ES-906
    }

    @Get('member/:memberNo/surety-cases')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all loan cases for a member (pending + active) for surety change form' })
    async getMemberSuretyCases(@Param('memberNo') memberNo: string) {
        return this.loanSuretyService.getLoanSuretyCases(memberNo);
    }

    // ==================== Query Operations ====================

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('search/member-loans')
    @ApiOperation({ summary: 'Search loans across loan_master and loan_pending' })
    async searchLoans(
        @Query('memberNumber') memberNumber?: string,
        @Query('loanCaseNo') loanCaseNo?: string,
        @Query('loanType') loanType?: string,
        @Query('status') status?: 'active' | 'pending' | 'all',
    ) {
        return this.loanQueryService.searchMemberLoans({
            memberNumber,
            loanCaseNo,
            loanType,
            status
        });
    }

    @Get('master/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan from loan_master (active loans)' })
    async getLoanFromMaster(@Param('caseNo') caseNo: string, @Query('memberNo') memberNo?: string, @Query('loantype') loantype?: string) {
        return this.loanQueryService.getMemberLoanFromMaster(caseNo, memberNo, loantype);
    }

    @Get('pending/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan from loan_pending (pending loans)' })
    async getLoanFromPending(@Param('caseNo') caseNo: string, @Query('memberNo') memberNo?: string) {
        return this.loanQueryService.getMemberLoanFromPending(caseNo, memberNo);
    }

    @Get('member/:memberNo/balances')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Share, regular-loan and emergency-loan balances of a member (Loan Application Financial Summary)' })
    async getMemberBalancesSummary(@Param('memberNo') memberNo: string) {
        return this.loanQueryService.getMemberBalancesSummary(memberNo);
    }

    @Get('member/:memberNo/master')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all active loans for a member from loan_master' })
    async getMemberLoansFromMaster(@Param('memberNo') memberNo: string) {
        return this.loanQueryService.getMemberLoansFromMaster(memberNo);
    }

    @Get('member/:memberNo/all')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all loans for a member from loan_pending' })
    async getMemberLoansFromPending(@Param('memberNo') memberNo: string) {
        return this.loanQueryService.getMemberLoansFromPending(memberNo);
    }

    @Get('case/:caseNo/consolidation-chain')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Full multi-hop consolidation chain for a case — every absorbed predecessor through to the currently-active head' })
    async getConsolidationChain(
        @Param('caseNo') caseNo: string,
        @Query('mbno') mbno: string,
        @Query('loantype') loantype: string,
    ) {
        if (!mbno || !loantype) throw new BadRequestException('mbno and loantype are required query params');
        return this.loanQueryService.getConsolidationChain(caseNo, mbno, loantype);
    }

    @Get('master/:caseNo/emi-schedule')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get EMI schedule for loan from loan_master with payment status' })
    async getEmiScheduleFromMaster(@Param('caseNo') caseNo: string, @Query('mbno') mbno?: string, @Query('loantype') loantype?: string) {
        return this.loanQueryService.getEmiScheduleFromMaster(caseNo, { mbno: mbno || undefined, loantype: loantype || undefined }); // ES-945
    }

    @Post('calculate-emi')
    @ApiOperation({ summary: 'Calculate EMI for given parameters' })
    async calculateEMI(
        @Body() body: { principal: number; annualRate: number; tenureMonths: number }
    ) {
        return this.loanQueryService.calculateEMI(
            body.principal,
            body.annualRate,
            body.tenureMonths
        );
    }

    @Post('amortization-schedule')
    @ApiOperation({ summary: 'Generate amortization schedule' })
    async generateAmortizationSchedule(
        @Body() body: { principal: number; annualRate: number; tenureMonths: number; startDate?: string }
    ) {
        return this.loanQueryService.generateAmortizationSchedule(
            body.principal,
            body.annualRate,
            body.tenureMonths,
            parseSafeDate(body.startDate)
        );
    }

    // ==================== Repayment / Early Closure Operations ====================
    // LoanRepaymentService (tiered grace/penal, RB-based early closure) previously had
    // no route reaching it at all -- these expose it through the real API surface,
    // matching this controller's existing style.

    // ES-828: retired. A repayment posted straight from this route moved only the loan sub-ledger and the loan balance (no voucher,
    // no GL, no cash book), let the client choose the principal / interest / penal split, needed no Pass approval and ignored a
    // pending hold on the loan. Since ES-558 every repayment is raised as a voucher (POST repayment/hold) and posted at Pass.
    @RequireMenuAction('LOAN_REPAYMENT', 'LOAN_PAYMENT') // ES-464
    @Post('repayment')
    @ApiOperation({ summary: 'Retired (ES-828): use POST repayment/hold, which raises the repayment in Past Transaction' })
    async recordLoanRepayment() {
        throw new BadRequestException(
            'A repayment is no longer posted directly. Raise it from the Loan Repayment window: it goes to Past Transaction and is posted when it is passed.',
        );
    }

    // ES-558: the Loan Repayment window raises a voucher in Past Transaction instead of posting at once.
    // Dues only: the amount can not be more than what is due (that is an early closure). Posting happens at Pass.
    @Post('repayment/preview')
    @RequireMenuAction('LOAN_REPAYMENT', 'LOAN_PAYMENT')
    @ApiOperation({ summary: 'How an amount would be applied to the dues now (nothing saved) (ES-558)' })
    async previewRepayment(
        @Body() body: { mbno: string; loancaseno: string; loantype?: string; amount: number; asOfDate?: string },
    ) {
        return this.repaymentHold.preview({
            mbno: String(body?.mbno || ''), loancaseno: String(body?.loancaseno || ''), loantype: body?.loantype,
            amount: Number(body?.amount),
            asOfDate: process.env.NODE_ENV === 'production' ? undefined : optionalDate(body?.asOfDate),
        });
    }

    @Post('repayment/hold')
    @RequireMenuAction('LOAN_REPAYMENT', 'LOAN_PAYMENT')
    @ApiOperation({ summary: 'Raise the loan-repayment voucher in Past Transaction (ES-558)' })
    async holdRepayment(
        @Body() body: { mbno: string; loancaseno: string; loantype?: string; amount: number; receiptNo?: string; narration?: string; paymentMode?: 'CASH' | 'BANK'; bankCode?: string; asOfDate?: string },
        @Req() req: any,
    ) {
        if (body?.asOfDate && process.env.NODE_ENV === 'production') {
            throw new BadRequestException('asOfDate is not permitted in production');
        }
        return this.repaymentHold.create({
            mbno: String(body?.mbno || ''), loancaseno: String(body?.loancaseno || ''), loantype: body?.loantype,
            amount: Number(body?.amount), receiptNo: body?.receiptNo, narration: body?.narration,
            paymentMode: body?.paymentMode, bankCode: body?.bankCode,
            asOfDate: process.env.NODE_ENV === 'production' ? undefined : optionalDate(body?.asOfDate),
        }, req?.user?.username || 'system');
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('repayment/pending/:mbno/:caseNo')
    @ApiOperation({ summary: 'The repayment waiting in Past Transaction for a loan, if any (ES-558)' })
    async pendingRepayment(@Param('mbno') mbno: string, @Param('caseNo') caseNo: string) {
        return { pending: await this.repaymentHold.getPendingForLoan(mbno, caseNo) };
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('position/:mbno/:caseNo')
    @ApiOperation({ summary: 'Loan Position: ledger vs loan record, schedule position, closure and notices — worked out now, nothing stored' })
    async getLoanPosition(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Param('caseNo') caseNo: string,
        @Query('loantype') loantype?: string,
        @Query('asOfDate') asOfDate?: string,
    ) {
        return this.loanPositionService.getPosition(
            mbno, caseNo, loantype,
            process.env.NODE_ENV === 'production' ? undefined : optionalDate(asOfDate),
        );
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('excess-payments/:mbno/:caseNo')
    @ApiOperation({ summary: 'Excess (above-EMI / advance) payments received on one loan — ES-551' })
    async getExcessPayments(
        @Param('mbno') mbno: string,
        @Param('caseNo') caseNo: string,
        @Query('loantype') loantype?: string,
    ) {
        return this.loanRepaymentService.getExcessPayments(mbno, caseNo, loantype);
    }

    @RequireMenuAction('LOAN_REPAYMENT', 'LOAN_PAYMENT', 'LOAN_EARLY_CLOSURE', 'EMI_CHART') // ES-927
    @Post('position/acknowledge')
    @ApiOperation({ summary: 'Save a "checked" confirmation for a Loan Position notice' })
    async acknowledgePositionNotice(
        @Body() body: { mbno: string; loancaseno: string; loantype?: string; code: string; date: string; amount: number; message?: string; username?: string; note?: string },
        @Req() req: any,
    ) {
        if (!body?.mbno || !body?.loancaseno || !body?.code || !body?.date || !Number.isFinite(Number(body.amount))) {
            throw new BadRequestException('mbno, loancaseno, code, date and amount are required');
        }
        return this.loanPositionService.acknowledge({ ...body, username: req?.user?.username || 'system', amount: Number(body.amount) }); // ES-464
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('due-status/:caseNo')
    @ApiOperation({ summary: 'What a loan currently owes, oldest-unpaid-first, including tiered penal' })
    async getDueStatus(
        @Param('caseNo') caseNo: string,
        @Query('asOfDate') asOfDate?: string,
        @Query('mbno') mbno?: string,
        @Query('loantype') loantype?: string,
    ) {
        // ES-935: mbno + loantype are optional; they pick one loan when several members share the case number
        return this.loanRepaymentService.getDueStatus(caseNo, process.env.NODE_ENV === 'production' ? undefined : optionalDate(asOfDate), { mbno, loantype });
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('member/:mbno/repayment-history')
    @ApiOperation({ summary: 'Full repayment ledger history for a member, across all their loans' })
    async getMemberRepaymentHistory(@Param('mbno') mbno: string) {
        return this.loanRepaymentService.getMemberRepaymentHistory(mbno);
    }

    @Get('case/:caseNo/repayment-summary')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Repayment totals (paid/principal/interest/penal) for one loan case' })
    async getLoanRepaymentSummary(@Param('caseNo') caseNo: string, @Query('mbno') mbno?: string, @Query('loantype') loantype?: string) {
        return this.loanRepaymentService.getLoanRepaymentSummary(caseNo, mbno, loantype);
    }

    // ES-765: the quote shows a member's loan figures, so it needs the right of a window that uses it (Early Closure or EMI Chart)
    @RequireMenuAction('LOAN_EARLY_CLOSURE', 'EMI_CHART')
    @Post('early-closure/quote/:caseNo')
    @HttpCode(200) // ES-944: a read-only quote answers 200, not 201
    @ApiOperation({ summary: 'Read-only early-closure quote using the true reducing-balance schedule' })
    async calculateEarlyClosure(
        @Param('caseNo') caseNo: string,
        @Body() body: { closureDate?: string; adjustment?: number; applyRdShare?: boolean; mbno?: string; adjustPayrollLag?: boolean; nextMonth?: boolean; loantype?: string },
    ) {
        const quoteDate = body?.closureDate ? parseSafeDate(body.closureDate) : undefined;
        await this.earlyClosureHold.assertClosureDateAllowed(quoteDate); // ES-1160
        return this.loanRepaymentService.calculateEarlyClosure(
            caseNo,
            quoteDate ?? await this.earlyClosureHold.defaultClosureDate(), // ES-1124
            body?.adjustment ?? 0,
            body?.applyRdShare ?? true,
            body?.mbno,
            body?.adjustPayrollLag === true,
            body?.nextMonth === true,
            body?.loantype || undefined, // ES-945
        );
    }

    // ES-556: every money movement goes through Past Transaction. This raises the dedicated early-closure voucher; with
    // nextMonth ON it waits there until the awaited EMI is received. Posting happens at Pass, not here.
    @Post('early-closure/hold/:caseNo')
    @RequireMenuAction('LOAN_EARLY_CLOSURE')
    @RequireAuthCode('early_closure')
    @ApiOperation({ summary: 'Raise the early-closure voucher in Past Transaction (ES-556)' })
    async holdEarlyClosure(
        @Param('caseNo') caseNo: string,
        @Body() body: { mbno?: string; closureDate?: string; adjustment?: number; applyRdShare?: boolean; adjustPayrollLag?: boolean; nextMonth?: boolean; paymentMode?: 'CASH' | 'BANK'; bankCode?: string; narration?: string; loantype?: string },
        @Req() req: any,
    ) {
        if (!body?.mbno) throw new BadRequestException('mbno is required.');
        return this.earlyClosureHold.create({
            mbno: String(body.mbno), loancaseno: caseNo, loantype: body.loantype || undefined, // ES-945
            closureDate: optionalDate(body.closureDate), adjustment: body.adjustment ?? 0,
            applyRdShare: body.applyRdShare ?? true, adjustPayrollLag: body.adjustPayrollLag === true,
            nextMonth: body.nextMonth === true, paymentMode: body.paymentMode, bankCode: body.bankCode, narration: body.narration,
        }, req?.user?.username || 'system');
    }

    @Get('early-closure/pending')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Early closures waiting in Past Transaction (ES-556)' })
    async pendingEarlyClosures(@Query('mbno') mbno?: string, @Query('caseNo') caseNo?: string) {
        if (mbno && caseNo) return { pending: await this.earlyClosureHold.getPendingForLoan(mbno, caseNo) };
        return { pending: await this.earlyClosureHold.listPending() };
    }

    // ES-522: delayed predecessor-payroll principal handed back to the member (tracked separately from the loan).
    @Get('early-closure/payroll-lag-refunds/:caseNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Delayed predecessor-payroll principal already returned to the member (ES-522)' })
    async listPayrollLagRefunds(@Param('caseNo') caseNo: string, @Query('mbno') mbno: string) {
        if (!mbno) throw new BadRequestException('mbno is required.');
        return this.loanRepaymentService.listPayrollLagRefunds(caseNo, mbno);
    }

    @Post('early-closure/payroll-lag-refunds/:caseNo')
    @RequireMenuAction('LOAN_EARLY_CLOSURE')
    @ApiOperation({ summary: 'Record that delayed predecessor-payroll principal was returned to the member (ES-522)' })
    async recordPayrollLagRefund(
        @Param('caseNo') caseNo: string,
        @Body() body: { mbno: string; principal?: number; interest?: number; amount?: number; refundedOn?: string; voucherNo?: string; narration?: string; loantype?: string },
        @Req() req: any,
    ) {
        if (!body?.mbno) throw new BadRequestException('mbno is required.');
        return this.loanRepaymentService.recordPayrollLagRefundForLoan(caseNo, String(body.mbno), {
            principal: body.principal !== undefined ? Number(body.principal) : undefined,
            interest: body.interest !== undefined ? Number(body.interest) : undefined,
            amount: body.amount !== undefined ? Number(body.amount) : undefined, refundedOn: body.refundedOn, voucherNo: body.voucherNo, narration: body.narration, loantype: body.loantype || undefined,
            recordedBy: req?.user?.username || 'system',
        });
    }

    // ES-580: the immediate closure ("settle now") is retired. It lowered RD/CD and Share and zeroed the loan but posted no
    // ledger, voucher or cash book. Since ES-556 every closure is raised as a Past Transaction voucher (route above) and
    // posted at Pass. The method stays in the service because the voucher's planning dry run (holdPlan) uses it.
    @Post('early-closure/execute/:caseNo')
    @RequireMenuAction('LOAN_EARLY_CLOSURE')
    @RequireAuthCode('early_closure')
    @ApiOperation({ summary: 'Retired (ES-580): use POST early-closure/hold/:caseNo, which raises the closure in Past Transaction' })
    async executeEarlyClosure() {
        throw new BadRequestException(
            'Early closure is no longer settled directly. Raise it from the Loan Early Closure window: it goes to Past Transaction and is posted when it is passed.',
        );
    }

    // ==================== Month-End Balance Snapshot ====================

    @RequireMenuAction('DAY_END') // ES-943: was open to every signed-in user
    @Post('month-end/snapshot')
    @ApiOperation({ summary: 'Capture a month-end loan balance snapshot for every member with an active loan' })
    async captureMonthEndSnapshot(@Body() body: { month: number; year: number }, @Req() req: any) {
        if (!body?.month || !body?.year) {
            throw new BadRequestException('month and year are required.');
        }
        // ES-943: a real month, not in the future (it stamps TODAY's balances, so 1900-2100 made no sense)
        // ES-1174: Number([12]) is 12, so an array or true used to pass; only a number or digits as text is a month / year
        if (!/^\d{1,4}$/.test(String(typeof body.month === 'object' ? '' : body.month).trim()) || !/^\d{1,4}$/.test(String(typeof body.year === 'object' ? '' : body.year).trim())) throw new BadRequestException('month and year must be whole numbers.');
        const mo = Number(body.month), yr = Number(body.year), now = new Date();
        if (!Number.isInteger(mo) || mo < 1 || mo > 12 || !Number.isInteger(yr) || yr < 2000) throw new BadRequestException('month must be 1-12 and year 2000 or later.');
        if (yr * 12 + mo > now.getFullYear() * 12 + now.getMonth() + 1) throw new BadRequestException('A month-end snapshot can not be taken for a future month.');
        // ES-943: the data is always today's balances, so only the month being closed (this one or the one just ended) is allowed; an older month would forge history
        if (yr * 12 + mo < now.getFullYear() * 12 + now.getMonth()) throw new BadRequestException('A month-end snapshot can only be taken for the current month or the month just ended.');
        return this.loanMonthEndService.captureMonthEndSnapshot(Number(body.month), Number(body.year), req?.user?.username || 'system'); // ES-943: audit row
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('month-end/report')
    @ApiOperation({ summary: 'The captured month-end loan balance snapshot for a given month/year' })
    async getMonthEndReport(@Query('month') month: string, @Query('year') year: string) {
        if (!month || !year) {
            throw new BadRequestException('month and year query params are required.');
        }
        return this.loanMonthEndService.getMonthlyBalanceReport(Number(month), Number(year));
    }

    @RequireMenuAction(...LOAN_READ_RIGHTS) // ES-927
    @Get('month-end/history/:mbno')
    @ApiOperation({ summary: "A member's full month-end loan balance history" })
    async getMemberMonthEndHistory(@Param('mbno') mbno: string) {
        if (!/^\d{1,15}$/.test(String(mbno ?? '').trim())) throw new BadRequestException('mbno must be a whole number'); // ES-1169
        return this.loanMonthEndService.getMemberBalanceHistory(mbno);
    }
}
