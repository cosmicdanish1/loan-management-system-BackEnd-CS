/**
 * Loan-interest income heads (ES-46).
 *
 * I1002 "INTT FROM MEMBER" is the parent/total interest head. Postings made
 * from ES-46 onward go to a child head per loan type so the General Ledger and
 * P&L can show Regular vs Emergency interest separately. History posted before
 * that stays on I1002 and is intentionally not backfilled.
 */
export const LOAN_INTEREST_PARENT_HEAD = 'I1002';

const LOAN_INTEREST_HEAD_BY_TYPE: Record<string, string> = {
    RLN: 'I1013', // INTT FROM MEMBER - REGULAR LOAN
    ALN: 'I1014', // INTT FROM MEMBER - EMERGENCY LOAN
};

/** Interest income head for a loan type; loan types without a dedicated head fall back to the I1002 parent. */
export function interestHeadForLoanType(loanType?: string | null): string {
    return LOAN_INTEREST_HEAD_BY_TYPE[String(loanType || '').trim().toUpperCase()] ?? LOAN_INTEREST_PARENT_HEAD;
}

/** I1002 plus every per-loan-type child, for reports that total loan interest across all of them. */
export const ALL_LOAN_INTEREST_HEADS: string[] = [
    LOAN_INTEREST_PARENT_HEAD,
    ...Object.values(LOAN_INTEREST_HEAD_BY_TYPE),
];

/**
 * ES-799: the loan-account (principal) head a disbursement debits. Regular loan (RLN) = A1002, every other type = A1047;
 * the same convention the repayment and early-closure vouchers use. The server derives it from the loan type, a client
 * supplied head is never trusted.
 */
export const REGULAR_LOAN_HEAD = 'A1002';
export const EMERGENCY_LOAN_HEAD = 'A1047';
export function principalHeadForLoanType(loanType?: string | null): string {
    return String(loanType || '').trim().toUpperCase() === 'RLN' ? REGULAR_LOAN_HEAD : EMERGENCY_LOAN_HEAD;
}

/**
 * ES-799: null when a staged loan line is acceptable (no head, or the loan-type head); otherwise the offending head code
 * (upper case), so the caller can refuse the voucher. Used by voucher creation and by Pass.
 */
export function wrongLoanLineHead(stagedCode: unknown, loanType?: string | null): string | null {
    const code = String(stagedCode ?? '').trim().toUpperCase();
    return code && code !== principalHeadForLoanType(loanType) ? code : null;
}
