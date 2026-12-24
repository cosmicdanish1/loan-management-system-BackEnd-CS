import { BadRequestException } from '@nestjs/common';

/** ES-902: the one rule for a demand year, used by Generate and by Import (2015 up to next year; a typo like 2033 made months that never post). */
export function assertDemandYear(year: number): void {
    const last = new Date().getFullYear() + 1;
    if (!Number.isInteger(year) || year < 2015 || year > last) {
        throw new BadRequestException(`Demand year ${year || ''} is outside the allowed range 2015 to ${last}`.replace('  ', ' '));
    }
}
