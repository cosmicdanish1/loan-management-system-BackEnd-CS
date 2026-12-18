import { BadRequestException } from '@nestjs/common';

/** ES-1103: a payment mode is CASH or BANK (any case). Nothing sent means CASH; any other text is refused, never silently turned into cash. */
export function payModeOf(value: unknown): 'CASH' | 'BANK' {
    if (value === undefined || value === null || String(value).trim() === '') return 'CASH';
    const v = String(value).trim().toUpperCase();
    if (v === 'CASH' || v === 'BANK') return v;
    throw new BadRequestException('paymentMode must be CASH or BANK.');
}
