/**
 * The member_balances column a ledger line on a head moves, and the direction rule of that column.
 * Same mapping Pass Transactions uses for journals: the two loan heads, RD/CD (L1004) and Share (L1001).
 * Every other head moves the ledger only. A CD / share line only moves the column when its account type says so
 * (CD / SHR), exactly as Pass does, so older untagged rows never change a member balance.
 */
export interface MemberBalanceColumn { col: 'emergency_loan_balance' | 'regularloan' | 'compulsory_deposit' | 'shares' | 'frsbalance'; type: 'LIABILITY' | 'ASSET' }

const MAP: Record<string, MemberBalanceColumn> = {
    A1047: { col: 'emergency_loan_balance', type: 'ASSET' },
    A1002: { col: 'regularloan', type: 'ASSET' },
    L1004: { col: 'compulsory_deposit', type: 'LIABILITY' },
    L1001: { col: 'shares', type: 'LIABILITY' },
    L1002: { col: 'frsbalance', type: 'LIABILITY' }, // ES-835: MD (FRS-1)
    L1045: { col: 'frsbalance', type: 'LIABILITY' }, // ES-835: MD1 (FRS-2)
};

export function memberBalanceColumn(headCode: string, accType?: string | null): MemberBalanceColumn | null {
    const code = String(headCode || '').trim().toUpperCase();
    const hit = MAP[code];
    if (!hit) return null;
    if (code === 'L1004' && String(accType || '').toUpperCase() !== 'CD') return null;
    if (code === 'L1001' && String(accType || '').toUpperCase() !== 'SHR') return null;
    if (code === 'L1002' && String(accType || '').toUpperCase() !== 'MD') return null;
    if (code === 'L1045' && String(accType || '').toUpperCase() !== 'MD1') return null;
    return hit;
}

/** The new value of the column after a DR or CR line of `amount`. */
export function movedBalance(current: number, column: MemberBalanceColumn, side: 'DR' | 'CR', amount: number): number {
    const up = column.type === 'LIABILITY' ? side === 'CR' : side === 'DR';
    return Math.round((current + (up ? amount : -amount)) * 100) / 100;
}
