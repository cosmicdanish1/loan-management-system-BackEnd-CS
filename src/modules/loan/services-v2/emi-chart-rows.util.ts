import { round2 } from './loan-rb-schedule.util';

/**
 * The instalments of one loan as the society bills them (same split as LoanRepaymentService.getInstallmentStatus):
 *  - principal: the same share every month (loan / n); the last one is what is really left, so the column adds up to the loan;
 *  - interest: the constant monthly interest inside the instalment (instalment - principal) for a loan with a frozen
 *    schedule version; an old loan without one keeps the interest of its own reducing-balance schedule when it has one,
 *    otherwise the interest hidden in instal_amt spread evenly.
 * Nothing here treats instal_amt as an annuity: the EMI Chart used to, which halved the principal and never reached zero.
 */
export interface InstalmentPlanInput {
    loanAmt: number;
    n: number;
    /** The instalment the loan bills every month (loan_master.instal_amt, or the version's monthly_installment). */
    instalAmt: number;
    /** Frozen principal share of the schedule version, when the loan has one. */
    monthlyPrincipal?: number | null;
    /** True when the figures come from a frozen schedule version. */
    hasVersion: boolean;
    /** Reducing-balance interest by instalment number, for an old loan without a version. */
    rbInterestByNo?: Map<number, number> | null;
}

export interface InstalmentRow {
    no: number;
    opening: number;
    principal: number;
    interest: number;
    emi: number;
    closing: number;
}

export function buildInstalmentPlan(i: InstalmentPlanInput): InstalmentRow[] {
    const { loanAmt, n, instalAmt } = i;
    if (!(n > 0) || !(loanAmt > 0)) return [];
    const share = i.hasVersion && i.monthlyPrincipal && i.monthlyPrincipal > 0 ? i.monthlyPrincipal : round2(loanAmt / n);
    const evenInterest = i.hasVersion
        ? Math.max(0, instalAmt - share)
        : Math.max(0, instalAmt * n - loanAmt) / n;

    const rows: InstalmentRow[] = [];
    let balance = loanAmt;
    for (let no = 1; no <= n; no++) {
        const principal = no === n ? round2(balance) : Math.min(share, round2(balance));
        const interest = round2(!i.hasVersion && i.rbInterestByNo?.has(no) ? (i.rbInterestByNo.get(no) as number) : evenInterest);
        const closing = no === n ? 0 : round2(balance - principal);
        rows.push({ no, opening: round2(balance), principal, interest, emi: round2(principal + interest), closing });
        balance = closing;
    }
    return rows;
}
