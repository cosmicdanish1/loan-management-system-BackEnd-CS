import { BadRequestException } from '@nestjs/common';

/**
 * ES-945: a member can hold two loan_master rows under one case number (for example ALN and RLN). When the caller
 * gave a member but no loan type and BOTH rows are open, no row may be guessed: answer the same 400 as
 * repayment/preview. One open and one closed row is not ambiguous (the open one is the loan).
 */
export function assertOneOpenLoanType(rows: any[], caseNo: string, mbno?: string | number | null, loantype?: string | null): void {
    if (loantype || mbno === undefined || mbno === null || String(mbno) === '') return;
    const open = new Set(rows.filter(r => (parseFloat(r.balance) || 0) > 0).map(r => String(r.loantype)));
    if (open.size > 1) {
        throw new BadRequestException(`Loan case ${caseNo} exists under more than one loan type for member ${mbno}; the loan type is required.`);
    }
}
