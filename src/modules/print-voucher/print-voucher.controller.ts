import { Controller, Get, Param, Query } from '@nestjs/common';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { PrintVoucherService } from './print-voucher.service';
import { VoucherPrintDto } from './dto/print-voucher.dto';

import { JournalVoucherDto } from './dto/journal-voucher.dto';
import { parseDateInput } from '../../common/pipes/query-parse.pipes';

// ES-1169: a date range typed by a caller (fromDate / toDate) must be real days; these lists take one day (date) but a bad range is not silently ignored
const checkRange = (fromDate?: string, toDate?: string) => {
    if (fromDate) parseDateInput(fromDate, 'fromDate');
    if (toDate) parseDateInput(toDate, 'toDate');
};

@Controller('print-voucher')
export class PrintVoucherController {
    constructor(private readonly printVoucherService: PrintVoucherService) { }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('list/all')
    async getAllVoucherNos(): Promise<string[]> {
        return this.printVoucherService.getAllVoucherNos();
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('list/by-date')
    async getAllVoucherReferences(@Query('date') date?: string, @Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
        checkRange(fromDate, toDate);
        return this.printVoucherService.getAllVoucherReferences(date);
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('journal/list/all')
    async getAllJournalVoucherNos(): Promise<string[]> {
        return this.printVoucherService.getAllJournalVoucherNos();
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('journal/list/by-date')
    async getAllJournalVoucherReferences(@Query('date') date?: string, @Query('fromDate') fromDate?: string, @Query('toDate') toDate?: string) {
        checkRange(fromDate, toDate);
        return this.printVoucherService.getAllJournalVoucherReferences(date);
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get('journal/:voucherNo')
    async getJournalVoucher(@Param('voucherNo') voucherNo: string, @Query('date') date?: string): Promise<JournalVoucherDto> {
        return this.printVoucherService.getJournalVoucherByNo(voucherNo, date);
    }

    @RequireMenuAction('PASS_TRANSACTIONS', 'RECEIPT_PAYMENT_VOUCHER_CREATION', 'RECEIPT_PAYMENT', 'VOUCHER_PAYMENT', 'JOURNAL_TRANSFER_ENTRY', 'LOAN_PAYMENT', 'LOAN_ENTRY', 'LOAN_REPAYMENT', 'LOAN_EARLY_CLOSURE', 'RECEIPT_PAYMENT_VOUCHER', 'JOURNAL_TRANSFER_VOUCHER') // ES-927
    @Get(':voucherNo')
    async getVoucher(@Param('voucherNo') voucherNo: string, @Query('date') date?: string): Promise<VoucherPrintDto> {
        return this.printVoucherService.getVoucherByNo(voucherNo, date);
    }
}
