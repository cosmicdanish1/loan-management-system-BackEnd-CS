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

/**
 * ES-906: loan case numbers are not unique across members in the migrated data. Every route that takes a case number answers the
 * same way when it belongs to more than one member and no member was given: 400, asking for the member. No row is guessed.
 */
export function assertOneMember(rows: any[], caseNo: string, mbno?: string | number | null): void {
    if (mbno !== undefined && mbno !== null && String(mbno).trim() !== '') return;
    const members = new Set(rows.map(r => String(r.mbno)));
    if (members.size > 1) {
        throw new BadRequestException(`Loan case ${caseNo} is used by ${members.size} members; the member number is required.`);
    }
}
