/**
 * ES-1034: things that must happen after money was applied to a loan by a path that does not go through
 * LoanRepaymentService (Demand Posting writes loan_repayment_ledger itself). A service that cares (the early-closure hold)
 * registers here; the posting path calls notifyLoanPayments after its transaction has committed. Lives in shared/ so the
 * transaction and loan modules need not import each other.
 */
export type LoanPaymentObserver = (mbno: string, loancaseno: string) => Promise<unknown>;

export const loanPaymentObservers: LoanPaymentObserver[] = [];

/** Never throws: a failing observer must not undo or hide the payment that was already committed. */
export async function notifyLoanPayments(cases: Array<{ mbno: any; loancaseno: any }>): Promise<void> {
    const seen = new Set<string>();
    for (const c of cases) {
        const key = `${c.mbno}|${c.loancaseno}`;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const o of loanPaymentObservers) {
            try { await o(String(c.mbno), String(c.loancaseno)); } catch { /* the observer logs its own failures */ }
        }
    }
}
