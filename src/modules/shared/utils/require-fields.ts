import { BadRequestException } from '@nestjs/common';

/** ES-1022: names every required field that is missing, so an empty body is a clear 400 and not a server error. */
export function requireFields(body: any, fields: Record<string, string>): void {
    const missing = Object.entries(fields)
        .filter(([key]) => body?.[key] === undefined || body?.[key] === null || String(body[key]).trim() === '')
        .map(([, label]) => label);
    if (missing.length) throw new BadRequestException(`Please give: ${missing.join(', ')}.`);
}
