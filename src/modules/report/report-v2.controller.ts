import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import {
    Controller,
    Get,
    Post,
    Body,
    Query,
    Param,
    BadRequestException,
    UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../auth/entities/user.entity';
import { assertSbEnabled } from '../shared/utils/sb-feature';
import {
    CashBookReportsService,
    MemberReportsService,
    LoanReportsService,
    DividendReportsService,
    DepositReportsService,
    UtilityReportsService,
    FinancialStatementsService,
} from './services-v2';
import { fyStartYearOf } from '../dividend/fy-dates';
import { wholeNumber, pageWindow, isoDate, numberOrUndefined } from './report-input';

/**
 * Report V2 Controller - Restructured endpoints using separated services.
 * 
 * @version 2.0 - Part of backend restructuring
 * 
 * All routes are prefixed with /v2/reports to run alongside original routes.
 * After migration is complete, these will replace the original routes.
 */
/** ES-1024: most rows one Detail Ledger answer carries; above it the answer says metadata.truncated */
export const DETAIL_LEDGER_MAX_ROWS = 20000;
/** ES-954: voters list without a limit */
export const VOTERS_MAX_ROWS = 20000;

@ApiTags('Reports')
@Controller('reports')
export class ReportV2Controller {
    constructor(
        private readonly cashBookReports: CashBookReportsService,
        private readonly memberReports: MemberReportsService,
        private readonly loanReports: LoanReportsService,
        private readonly dividendReports: DividendReportsService,
        private readonly depositReports: DepositReportsService,
        private readonly utilityReports: UtilityReportsService,
        private readonly financialStatements: FinancialStatementsService,
    ) { }

    // ==================== Cash Book Reports ====================

    @Post('cashbook/daily')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get daily cash book report (voucher-wise)' })
    async getCashBookDaily(@Body() dto: { date: string }) {
        return this.cashBookReports.getCashBookDaily(dto.date);
    }

    @Post('cashbook2/daily')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get daily cash book report (head-wise from tblcashbook)' })
    async getCashBook2Daily(@Body() dto: { date: string }) {
        return this.cashBookReports.getCashBook2Daily(dto.date);
    }

    @Post('cashbook/monthly')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get monthly cash book summary' })
    async getCashBookMonthly(@Body() dto: { month: string; year: number; limit?: number; offset?: number }) {
        return this.cashBookReports.getCashBookMonthly(dto);
    }

    @Post('ledger/detail')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get detail ledger for a head code' })
    async getDetailLedger(@Body() dto: { head_code: string; from_date: string; to_date: string; limit?: number; offset?: number }) {
        // ES-1024: no limit used to mean the whole head (66 MB); the service now caps it, and limit/offset are checked here
        const page = pageWindow(dto?.limit, dto?.offset, DETAIL_LEDGER_MAX_ROWS);
        // ES-1104: real dates and From not after To, like the sibling reports
        const from = isoDate(dto?.from_date, 'from_date');
        const to = isoDate(dto?.to_date, 'to_date');
        if (from! > to!) throw new BadRequestException('From date cannot be after To date');
        return this.cashBookReports.getDetailLedger({ ...dto, limit: page.limit, offset: page.offset });
    }

    @Post('bank/ledger')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get bank detail ledger' })
    async getBankDetailLedger(@Body() dto: { bank_head_code: string; from_date: string; to_date: string; limit?: number; offset?: number }) {
        if (typeof dto?.bank_head_code !== 'string' || dto.bank_head_code.trim() === '') throw new BadRequestException('bank_head_code is required');
        isoDate(dto.from_date, 'from_date');
        isoDate(dto.to_date, 'to_date');
        const page = pageWindow(dto.limit, dto.offset, DETAIL_LEDGER_MAX_ROWS, undefined as any);
        return this.cashBookReports.getBankDetailLedger({ ...dto, limit: dto.limit === undefined ? undefined : page.limit, offset: dto.offset === undefined ? undefined : page.offset });
    }

    @Get('heads')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get list of account heads' })
    async getHeadList() {
        return this.cashBookReports.getHeadList();
    }

    @Get('banks')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get list of bank accounts' })
    async getBankList(@Query('for') forWhat?: string) {
        return this.cashBookReports.getBankList(String(forWhat ?? '').toLowerCase() === 'payment'); // ES-814
    }

    // ==================== Member Reports ====================

    @Get('member/profile/:memberNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get member profile' })
    async getMemberProfile(@Param('memberNo') memberNo: string) {
        return this.memberReports.getMemberProfile({ memberNo: wholeNumber(memberNo, 'memberNo')! });
    }

    @Post('member/statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get member statement' })
    async getMemberStatement(@Body() dto: { memberNo: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
        wholeNumber(dto?.memberNo, 'memberNo');
        isoDate(dto.fromDate, 'fromDate', true);
        isoDate(dto.toDate, 'toDate', true);
        pageWindow(dto.limit, dto.offset, 5000, 5000);
        return this.memberReports.getMemberStatement(dto);
    }

    @Get('voters-list')
    @RequireMenuAction('VOTERS_WITHDRAWL_LIST') // ES-957
    @ApiOperation({ summary: 'Get voters list' })
    async getVotersList(@Query() dto: {
        division?: string;
        branch?: string;
        memberStatus?: string;
        sortBy?: string;
        search?: string;
        limit?: number;
        offset?: number
    }) {
        // ES-954: bad limit/offset answer a clear 400; no limit used to mean every voter (1.6 MB), so it is capped
        const page = pageWindow(dto.limit, dto.offset, VOTERS_MAX_ROWS);
        return this.memberReports.getVotersList({ ...dto, limit: page.limit, offset: page.offset });
    }

    @Post('member/balance-range')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get members by balance range' })
    async getMemberBalanceRange(@Body() dto: { minBalance: number; maxBalance: number; limit?: number; offset?: number }) {
        return this.memberReports.getMemberBalanceRangeReport(dto);
    }

    @Get('member-balance-range')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'fromAccountNo', required: true, description: 'First member account number of the range' })
    @ApiQuery({ name: 'toAccountNo', required: true, description: 'Last member account number of the range' })
    @ApiOperation({ summary: 'Get members by account number range' })
    async getMemberBalanceByMemberRange(@Query() dto: { fromAccountNo: string; toAccountNo: string }) {
        return this.memberReports.getAccountBalanceReport(dto);
    }

    @Post('jotting')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get jotting report' })
    async getJottingReport(@Body() dto: { wingNo?: string; officeNo?: string; loanType?: string; limit?: number; offset?: number }) {
        return this.memberReports.getJottingReport(dto);
    }

    @Get('member-ledger')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get member ledger' })
    async getMemberLedger(@Query() dto: { memberNo: string; fromDate: string; toDate: string; headCode?: string }) {
        wholeNumber(dto.memberNo, 'memberNo');
        isoDate(dto.fromDate, 'fromDate');
        isoDate(dto.toDate, 'toDate');
        return this.memberReports.getMemberLedger(dto);
    }

    @Get('annual-member-statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get annual member statement' })
    async getAnnualMemberStatement(@Query() dto: { wingNo?: string; officeNo?: string }) {
        isoDate((dto as any).fromDate, 'fromDate', true); isoDate((dto as any).toDate, 'toDate', true); // ES-1169
        return this.memberReports.getAnnualMemberStatement(dto);
    }

    @Get('yearly-member-statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get yearly member statement' })
    async getYearlyMemberStatement(@Query() dto: { fromDate: string; toDate: string; wingNo?: string; officeNo?: string; fromMemberNo: string; toMemberNo: string; sortBy?: string }) {
        isoDate(dto.fromDate, 'fromDate');
        isoDate(dto.toDate, 'toDate');
        wholeNumber(dto.fromMemberNo, 'fromMemberNo');
        wholeNumber(dto.toMemberNo, 'toMemberNo');
        return this.memberReports.getYearlyMemberStatement(dto);
    }

    // ==================== Loan Reports ====================

    @Post('defaulters')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get defaulter list' })
    async getDefaulterList(@Body() dto: { minBalance?: number; loanType?: string; limit?: number; offset?: number }) {
        // ES-954: a text minBalance was ignored and every row came back
        const minBalance = numberOrUndefined(dto?.minBalance, 'minBalance');
        return this.loanReports.getDefaulterList({ ...dto, minBalance });
    }

    @Post('loans/new-disbursed')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get newly disbursed loans' })
    async getNewLoanDisbursed(@Body() dto: { fromDate: string; toDate: string; loanType?: string; memberNo?: string; limit?: number; offset?: number }) {
        return this.loanReports.getNewLoanDisbursed(dto);
    }

    @Get('member/:memberNo/loan-cases')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan cases for a member' })
    async getMemberLoanCases(@Param('memberNo') memberNo: string) {
        return this.loanReports.getMemberLoanCases(wholeNumber(memberNo, 'memberNo')!);
    }

    @Post('member/loan-ledger')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get member loan ledger' })
    async getMemberLoanLedger(@Body() dto: { memberNo: string; loanCaseNo?: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
        wholeNumber(dto.memberNo, 'memberNo'); isoDate(dto.fromDate, 'fromDate', true); isoDate(dto.toDate, 'toDate', true); // ES-1169
        return this.loanReports.getMemberLoanLedger(dto);
    }

    @Get('member-loan-detail')
    @RequireMenuAction('MEMBER_LOAN_DETAIL') // ES-957
    @ApiOperation({ summary: 'Get member loan detail report' })
    async getMemberLoanDetail(@Query() dto: { memberFrom: string; memberTo: string; loanType?: string }) {
        wholeNumber(dto.memberFrom, 'memberFrom', true);
        wholeNumber(dto.memberTo, 'memberTo', true);
        return this.loanReports.getMemberLoanDetail(dto);
    }

    @Get('loan-contributions-register')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'memberNo', required: true, description: 'Member number' })
    @ApiQuery({ name: 'fromDate', required: true, description: 'Start date, YYYY-MM-DD' })
    @ApiQuery({ name: 'toDate', required: true, description: 'End date, YYYY-MM-DD' })
    @ApiOperation({ summary: 'Get loan contributions register' })
    async getLoanContributionsRegister(@Query() dto: { memberNo: string; fromDate: string; toDate: string }) {
        wholeNumber(dto.memberNo, 'memberNo'); isoDate(dto.fromDate, 'fromDate'); isoDate(dto.toDate, 'toDate'); // ES-1169
        return this.loanReports.getLoanContributionsRegister(dto);
    }

    @Get('adhoc-reports')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'reportType', required: true, description: 'Which report to run', enum: ['member_wise', 'account_wise', 'transaction_wise', 'balance_summary', 'custom'] })
    @ApiQuery({ name: 'fromDate', required: false, description: 'Start date, YYYY-MM-DD' })
    @ApiQuery({ name: 'toDate', required: false, description: 'End date, YYYY-MM-DD' })
    @ApiQuery({ name: 'memberNo', required: false, description: 'Member number' })
    @ApiQuery({ name: 'accountType', required: false, description: 'Account type' })
    @ApiQuery({ name: 'customQuery', required: false, description: 'Only for reportType custom' })
    @ApiOperation({ summary: 'Get AdHoc reports' })
    // ES-936: member_wise lists addresses of members, so the whole route is administrator-only
    @UseGuards(RoleGuard)
    @Roles(UserRole.ADMIN)
    async getAdHocReports(@Query() dto: any) {
        return this.utilityReports.getAdHocReports(dto);
    }

    @Get('surety-register')
    @RequireMenuAction('SURETY_REGISTER') // ES-957
    @ApiOperation({ summary: 'Get surety register' })
    async getSuretyRegister(@Query() dto: { memberFrom?: string; memberTo?: string; memberNo?: string; loanType?: string; limit?: number; offset?: number; includeClosed?: boolean | string }) {
        return this.loanReports.getSuretyRegister(dto);
    }

    @Get('loan-types')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan types' })
    async getLoanTypes() {
        return this.loanReports.getLoanTypes();
    }

    @Get('loan-nil-certificate/:memberNo')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get loan nil certificate' })
    async getLoanNilCertificate(@Param('memberNo') memberNo: string) {
        return this.loanReports.getLoanNilCertificate(wholeNumber(memberNo, 'memberNo')!);
    }

    @Post('loans/interest-statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get interest receivable/received statement' })
    async getInterestStatement(@Body() dto: { fromMonth?: number; fromYear?: number; toMonth?: number; toYear?: number; branch?: string; wingNo?: string; fromMember?: string; toMember?: string }) {
        return this.loanReports.getInterestStatement(dto);
    }

    // ==================== Dividend Reports ====================

    // ==================== Dividend Reports ====================

    @Get('dividend-report')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get dividend report' })
    async getDividendReport(@Query() dto: { year?: string; financialYear?: string; wingName?: string; officeName?: string; dividendRate?: number; limit?: number; offset?: number; sortBy?: string }) {
        // Frontend sends financialYear like "2024-2025" or year
        // a dividend is stored under the year its financial year STARTS in; Jan-Mar still belongs to the year before (ES-597)
        const year = dto.year ? parseInt(dto.year) : (dto.financialYear ? parseInt(dto.financialYear.split('-')[0]) : fyStartYearOf());
        const dividendRate = dto.dividendRate ? parseFloat(dto.dividendRate.toString()) : 10;
        return this.dividendReports.getDividendReport({
            year,
            wingNo: dto.wingName,
            officeNo: dto.officeName,
            dividendRate,
            limit: dto.limit,
            offset: dto.offset
        });
    }

    @Get('dividend-paid')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get dividend paid report' })
    async getDividendPaid(@Query() dto: { wingName?: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
        return this.dividendReports.getDividendPaid({
            year: fyStartYearOf(), // used only when no dates are given; logic otherwise uses the date range
            wingNo: dto.wingName,
            fromDate: dto.fromDate,
            toDate: dto.toDate,
            limit: dto.limit,
            offset: dto.offset
        });
    }

    @Get('dividend-warrant')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get dividend warrant' })
    async getDividendWarrant(@Query() dto: { wingName?: string; officeName?: string; fromDate?: string; uptoDate?: string; memberNo?: string; sortBy?: string }) {
        wholeNumber(dto.memberNo, 'memberNo', true); isoDate(dto.fromDate, 'fromDate', true); isoDate(dto.uptoDate, 'uptoDate', true); // ES-1169
        return this.dividendReports.getDividendWarrant({
            memberNo: dto.memberNo,
            year: fyStartYearOf(dto.fromDate ? new Date(dto.fromDate) : new Date()), // the financial year the From date falls in
            wingNo: dto.wingName,
            officeNo: dto.officeName,
            fromDate: dto.fromDate,
            toDate: dto.uptoDate
        });
    }

    @Get('interest-list')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get interest list' })
    async getInterestList(@Query() dto: { financialYear?: string; wingName?: string; accountType?: string; sortBy?: string; limit?: number; offset?: number }) {
        const year = dto.financialYear ? parseInt(dto.financialYear.split('-')[0]) : new Date().getFullYear();
        return this.dividendReports.getInterestList({
            year,
            wingNo: dto.wingName,
            type: dto.accountType,
            limit: dto.limit,
            offset: dto.offset
        });
    }

    @Get('share-warrant')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get share warrant' })
    async getShareWarrant(@Query() dto: { memberFrom: string; memberTo: string; warrantDate?: string }) {
        wholeNumber(dto.memberFrom, 'memberFrom', true);
        wholeNumber(dto.memberTo, 'memberTo', true);
        return this.dividendReports.getShareWarrant(dto);
    }

    @Post('interest-certificate')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get interest certificate' })
    async getInterestCertificate(@Body() dto: { memberNo: string; year?: number; fromDate?: string; toDate?: string }) {
        return this.dividendReports.getInterestCertificate(dto);
    }

    // ==================== Deposit Reports ====================

    @Post('rd/statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get RD statement' })
    async getRDStatement(@Body() dto: { memberNo?: string; fromDate?: string; toDate?: string }) {
        wholeNumber(dto.memberNo, 'memberNo', true); isoDate(dto.fromDate, 'fromDate', true); isoDate(dto.toDate, 'toDate', true); // ES-1169
        return this.depositReports.getRDStatement(dto);
    }

    @Post('saving/statement')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get saving statement' })
    async getSavingStatement(@Body() dto: { memberNo: string; fromDate?: string; toDate?: string }) {
        assertSbEnabled();
        wholeNumber(dto.memberNo, 'memberNo'); isoDate(dto.fromDate, 'fromDate', true); isoDate(dto.toDate, 'toDate', true); // ES-1169
        return this.depositReports.getSavingStatement(dto);
    }

    @Post('deposit/maturity')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get deposit maturity report' })
    async getDepositMaturity(@Body() dto: { fromDate: string; toDate: string; depositType?: string }) {
        return this.depositReports.getDepositMaturity(dto);
    }

    @Get('share-certificate')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'memberNo', required: true, description: 'Member number' })
    @ApiQuery({ name: 'certificateNo', required: false, description: 'Certificate number' })
    @ApiOperation({ summary: 'Get share certificate' })
    async getShareCertificate(@Query() dto: { memberNo: string; certificateNo?: string }) {
        return this.depositReports.getShareCertificate(dto);
    }

    @Get('recurring-details')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get recurring details' })
    async getRecurringDetails(@Query() dto: { memberNo: string }) {
        wholeNumber(dto.memberNo, 'memberNo'); // ES-1169
        return this.depositReports.getRecurringDetails(dto);
    }

    @Get('lien-account-information')
    @RequireMenuAction('LIEN_ACCOUNT_INFORMATION') // ES-957
    @ApiOperation({ summary: 'Get lien account information' })
    async getLienAccountInformation() {
        return this.depositReports.getLienAccountInformation();
    }

    @Get('passbook-printing')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get passbook printing data' })
    async getPassBookPrinting(@Query() dto: any) {
        return this.depositReports.getPassBookPrinting(dto);
    }

    // ES-772: resetting the print tracking needs the Pass Book Printing right
    @RequireMenuAction('PASS_BOOK_PRINTING')
    @Post('passbook-reset')
    @ApiOperation({ summary: 'Reset passbook print tracking for a member' })
    async resetPassbookPrinting(@Body() body: { memberNo: string; accountType?: string }) {
        if (!body?.memberNo) {
            throw new BadRequestException('memberNo is required');
        }
        return this.depositReports.resetPassbookPrinting(body.memberNo, body.accountType);
    }

    // ES-948: same right as passbook-reset
    @RequireMenuAction('PASS_BOOK_PRINTING')
    @Post('passbook-update-tracking')
    @ApiOperation({ summary: 'Update passbook tracking after print' })
    async updatePassbookTracking(@Body() body: { memberNo: string; accountType: string; lastLedgerId: number; lastLineNo: number; ledgerIds?: number[] }) {
        if (!body?.memberNo || !body?.accountType) {
            throw new BadRequestException('memberNo and accountType are required');
        }
        if (!/^\d{1,18}$/.test(String(body.memberNo).trim())) throw new BadRequestException('memberNo must be a member number');
        if (!Number.isInteger(Number(body.lastLedgerId)) || Number(body.lastLedgerId) < 0 || !Number.isInteger(Number(body.lastLineNo)) || Number(body.lastLineNo) < 0) {
          throw new BadRequestException('lastLedgerId and lastLineNo must be whole numbers of 0 or more');
        }
        // ES-1312: the ledger rows just printed; an app that does not send them is recorded by lastLedgerId alone
        if (body.ledgerIds !== undefined && (!Array.isArray(body.ledgerIds) || body.ledgerIds.length > 5000
            || body.ledgerIds.some((id) => !Number.isInteger(id) || id < 1 || id > 2147483647))) {
          throw new BadRequestException('ledgerIds must be a list of up to 5000 ledger numbers');
        }
        return this.depositReports.updatePassbookTracking(body.memberNo, body.accountType, body.lastLedgerId, body.lastLineNo, body.ledgerIds);
    }

    // ==================== Financial Statements (Trial/BS/PL) ====================

    @Get('schedule')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get all report schedules' })
    async getAllReportSchedules(@Query('type') type?: string) {
        return this.financialStatements.getAllReportSchedules(type);
    }

    @Get('schedule/:id')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get report schedule details' })
    async getReportScheduleDetails(@Param('id') id: string) {
        return this.financialStatements.getReportScheduleDetails(parseInt(wholeNumber(id, 'id')!, 10));
    }

    // ES-765: changing or running a report schedule is administrator-only (no window uses these two routes)
    @UseGuards(RoleGuard)
    @Roles(UserRole.ADMIN)
    @Post('schedule')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Create or update report schedule' })
    async createReportSchedule(@Body() dto: {
        schedule_name: string;
        template_name: string;
        report_type: string;
        details: { particulars: string; code_from: string; code_to: string }[];
        id?: number;
    }) {
        return this.financialStatements.createReportSchedule(dto);
    }

    @RequireMenuAction('P_L_BALANCE_SHEET') // ES-298
    @Get('balance-sheet')
    @ApiOperation({ summary: 'Get Balance Sheet' })
    async getBalanceSheet(
        @Query('asOnDate') asOnDate?: string,
        @Query('includeZeroClosing') includeZeroClosing?: string,
        @Query('includeZeroTransaction') includeZeroTransaction?: string,
    ) {
        asOnDate = isoDate(asOnDate, 'asOnDate', true); // ES-1104: an impossible day is a clear 400, not a database error
        return this.financialStatements.getBalanceSheet(
            asOnDate,
            includeZeroClosing !== 'false',
            includeZeroTransaction !== 'false',
        );
    }

    @RequireMenuAction('P_L_BALANCE_SHEET')
    @Get('profit-loss')
    @ApiOperation({ summary: 'Get Profit & Loss for a period' })
    async getProfitLoss(
        @Query('fromDate') fromDate: string,
        @Query('toDate') toDate: string,
        @Query('includeZeroTransaction') includeZeroTransaction?: string,
    ) {
        return this.financialStatements.getProfitLoss(fromDate, toDate, includeZeroTransaction !== 'false');
    }

    @UseGuards(RoleGuard)
    @Roles(UserRole.ADMIN)
    @Post('schedule/execute')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Execute report schedule' })
    async executeReportSchedule(@Body() dto: {
        scheduleId: number;
        fromDate: string;
        toDate: string;
        financialYearStart: string;
    }) {
        return this.financialStatements.executeReportSchedule(dto);
    }

    // ==================== Utility Reports ====================

    @Get('wings')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get wing list' })
    async getWingList() {
        return this.utilityReports.getWingList();
    }

    @Get('offices')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get office list' })
    async getOfficeList(@Query('wingNo') wingNo?: string) {
        return this.utilityReports.getOfficeList(wingNo);
    }

    @Get('divisions')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Get division list' })
    async getDivisionList(@Query('wingNo') wingNo?: string) {
        return this.utilityReports.getDivisionList(wingNo);
    }

    @Get('account-closing')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'month', required: true, description: 'Month, 1 to 12', type: Number })
    @ApiQuery({ name: 'year', required: true, description: 'Year, for example 2026', type: Number })
    @ApiQuery({ name: 'accountType', required: false, description: 'Account type' })
    @ApiOperation({ summary: 'Get account closing register' })
    async getAccountClosingRegister(@Query() dto: { month: number; year: number; accountType?: string }) {
        return this.utilityReports.getAccountClosingRegister(dto);
    }

    @Get('recovery-details')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiQuery({ name: 'memberNo', required: true, description: 'Member number' })
    @ApiQuery({ name: 'month', required: true, description: 'Month' })
    @ApiQuery({ name: 'year', required: true, description: 'Year, for example 2026', type: Number })
    @ApiQuery({ name: 'wingNo', required: false, description: 'Wing number' })
    @ApiOperation({ summary: 'Get recovery details' })
    async getRecoveryDetails(@Query() dto: { memberNo: string; month: string; year: number; wingNo?: string }) {
        return this.utilityReports.getRecoveryDetails(dto);
    }

    @Get('diagnostic')
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-957
    @ApiOperation({ summary: 'Run diagnostic check' })
    async diagnosticCheck() {
        return this.utilityReports.diagnosticCheck();
    }
}
