import { BadRequestException } from '@nestjs/common';

/** ES-954: the report routes take inline types, so the global ValidationPipe never runs. These checks name the field. */

/** A whole number >= 0 written as digits (member numbers, ids). Empty / undefined passes only when `optional`. */
export function wholeNumber(raw: any, name: string, optional = false): string | undefined {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        if (optional) return undefined;
        throw new BadRequestException(`${name} is required`);
    }
    const s = String(raw).trim();
    if (!/^\d{1,15}$/.test(s)) throw new BadRequestException(`${name} must be a whole number`);
    return s;
}

/** limit/offset: whole numbers, limit 1..max. Not given -> the default. */
export function pageWindow(limit: any, offset: any, max: number, dflt = max): { limit: number; offset: number } {
    const n = (raw: any, name: string, min: number) => {
        if (raw === undefined || raw === null || raw === '') return undefined;
        if (!/^-?\d+$/.test(String(raw).trim())) throw new BadRequestException(`${name} must be a whole number`);
        const v = Number(raw);
        if (v < min) throw new BadRequestException(`${name} must be ${min} or more`);
        return v;
    };
    const l = n(limit, 'limit', 1);
    const o = n(offset, 'offset', 0);
    if (l !== undefined && l > max) throw new BadRequestException(`limit must be ${max} or less`);
    return { limit: l ?? dflt, offset: o ?? 0 };
}

export function isoDate(raw: any, name: string, optional = false): string | undefined {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        if (optional) return undefined;
        throw new BadRequestException(`${name} is required`);
    }
    const s = String(raw).trim().slice(0, 10);
    // ES-1104: a day that does not exist (2026-02-31) is refused too; Date.parse rolls it over into March
    const real = /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
    if (!real) {
        throw new BadRequestException(`${name} must be a date like 2026-04-01`);
    }
    return s;
}

export function numberOrUndefined(raw: any, name: string): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const v = Number(raw);
    if (typeof raw === 'boolean' || !Number.isFinite(v)) throw new BadRequestException(`${name} must be a number`);
    return v;
}
