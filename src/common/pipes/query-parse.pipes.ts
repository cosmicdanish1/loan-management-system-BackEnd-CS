import { ArgumentMetadata, BadRequestException, Injectable, NotFoundException, PipeTransform } from '@nestjs/common';

/**
 * ES-942: query / path parsing that answers a plain 400 (or 404) instead of silently guessing or reaching the database.
 */

/** true / false / 1 / 0 (any case); absent stays undefined; anything else is a 400. */
@Injectable()
export class ParseOptionalBoolPipe implements PipeTransform<any, boolean | undefined> {
    transform(value: any, metadata?: ArgumentMetadata): boolean | undefined {
        if (value === undefined || value === null || value === '') return undefined;
        if (typeof value === 'boolean') return value;
        const v = String(value).trim().toLowerCase();
        if (v === 'true' || v === '1') return true;
        if (v === 'false' || v === '0') return false;
        throw new BadRequestException(`${metadata?.data || 'value'} must be true or false`);
    }
}

/** A whole number inside [min, max]; used after ParseIntPipe / DefaultValuePipe. */
export class IntRangePipe implements PipeTransform<any, number> {
    constructor(private readonly name: string, private readonly min: number, private readonly max: number) {}
    transform(value: any): number {
        const n = Number(value);
        if (!Number.isInteger(n)) throw new BadRequestException(`${this.name} must be a whole number`);
        if (n < this.min) throw new BadRequestException(`${this.name} must be ${this.min} or more`);
        if (n > this.max) throw new BadRequestException(`${this.name} must be ${this.max} or less`);
        return n;
    }
}

/** A row id from the URL: text is a 400; a number too big to be an id is simply not found (404), never a database error. */
@Injectable()
export class ParseIdPipe implements PipeTransform<any, number> {
    transform(value: any, metadata?: ArgumentMetadata): number {
        const s = String(value ?? '').trim();
        if (!/^\d+$/.test(s)) throw new BadRequestException(`${metadata?.data || 'id'} must be a whole number`);
        const n = Number(s);
        if (n < 1 || n > 2147483647) throw new NotFoundException('Record not found');
        return n;
    }
}

/** A whole number from a query string with a default and bounds, as one pipe. */
export class BoundedIntQueryPipe implements PipeTransform<any, number> {
    constructor(private readonly name: string, private readonly def: number, private readonly min: number, private readonly max: number) {}
    transform(value: any): number {
        if (value === undefined || value === null || value === '') return this.def;
        // ES-1102: the global ValidationPipe turns a missing query value of a `number` parameter into NaN BEFORE this pipe runs,
        // so NaN is "not sent" and the default applies (text such as "abc" also reaches here as NaN: the default is used).
        if (typeof value === 'number' && Number.isNaN(value)) return this.def;
        const s = String(value).trim();
        if (!/^-?\d+$/.test(s)) throw new BadRequestException(`${this.name} must be a whole number`);
        const n = Number(s);
        if (n < this.min) throw new BadRequestException(`${this.name} must be ${this.min} or more`);
        if (n > this.max) throw new BadRequestException(`${this.name} must be ${this.max} or less`);
        return n;
    }
}

/** ES-944: a date typed in a query or body: YYYY-MM-DD (or a full ISO time) that is a real day, otherwise a 400 naming the field. */
export function parseDateInput(raw: any, name: string): Date {
    const s = String(raw ?? '').trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(s);
    const t = new Date(s);
    if (!m || Number.isNaN(t.getTime())) throw new BadRequestException(`${name} must be a valid date (YYYY-MM-DD)`);
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const chk = new Date(Date.UTC(y, mo - 1, d));
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) {
        throw new BadRequestException(`${name} must be a valid date (YYYY-MM-DD)`);
    }
    return t;
}

/**
 * ES-1163: an amount typed in a body: a real number (or digits as text), never true / [5] / {} / empty. Number(true) is 1 and Number([5]) is 5,
 * which used to turn such values into a real payment.
 */
export function parseAmountInput(raw: any, name: string): number {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw)) throw new BadRequestException(`${name} must be a number`);
        return raw;
    }
    if (typeof raw === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(raw)) return Number(raw);
    throw new BadRequestException(`${name} must be a number`);
}
