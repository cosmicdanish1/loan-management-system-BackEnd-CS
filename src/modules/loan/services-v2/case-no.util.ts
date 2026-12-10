import { BadRequestException } from '@nestjs/common';

/**
 * ES-810: a loan case number is a whole number above 0. Anything else is a 400 with a plain message
 * (it used to reach `::numeric` in SQL and come back as a 500).
 */
export function requireCaseNo(raw: unknown, label = 'Loan case number'): string {
    const text = String(raw ?? '').trim();
    if (!/^\d{1,15}$/.test(text) || Number(text) <= 0) {
        throw new BadRequestException(`${label} must be a whole number greater than 0.`);
    }
    return String(Number(text));
}

/**
 * ES-811: blank, "0" and null all mean "no surety". One stored value (0, as the application already uses) is
 * returned for all of them; any other value must be a whole member number.
 */
export function normaliseSurety(raw: unknown, label = 'Surety'): string {
    const text = String(raw ?? '').trim();
    if (text === '' || /^0+$/.test(text)) return '0';
    if (!/^\d{1,15}$/.test(text)) throw new BadRequestException(`${label} must be a member number or left blank.`);
    return text;
}

export const isRealSurety = (v: unknown): boolean => normaliseSurety(v) !== '0';
