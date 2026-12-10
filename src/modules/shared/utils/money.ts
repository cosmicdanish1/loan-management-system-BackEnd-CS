import { BadRequestException } from '@nestjs/common';

/** True when the amount has at most 2 decimals (paise). Works on the value the user typed, so 100.555 is refused
 *  and 100.55 passes even though 100.55 is not exact in binary. */
export function hasAtMostTwoDecimals(amount: number): boolean {
    if (!Number.isFinite(amount)) return false;
    return Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6;
}

/** ES-846 / ES-1029: money entered by a person is whole paise. Refuse more decimals instead of rounding
 *  each place differently (ledger, voucher, member balance) and drifting by a paisa. */
export function assertTwoDecimals(amount: number, label: string): void {
    if (!hasAtMostTwoDecimals(amount)) {
        throw new BadRequestException(`${label} can have at most 2 decimal places (paise).`);
    }
}
