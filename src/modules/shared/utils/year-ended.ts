import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { FY_DATE } from '../../utilities/carry-forward.sql';
import { getWorkingDateText } from './posting-date';

const logger = new Logger('YearEnded');

/**
 * ES-969: year-end work (Transfer Entries, P&L Year End, and the RD/CD year closing with its interest) is allowed only once
 * the year's last day is the open working date or already behind it. Otherwise a running year could be closed months early:
 * its figures would come from a half-finished year and be dated in the future.
 * The rule RULE_YEAR_END_ALLOW_EARLY = 'true' in system_configs lifts it (off by default; meant for a test database).
 */
export async function assertYearHasEnded(
    runner: { query: (sql: string, params?: any[]) => Promise<any> },
    yearCode: number,
    what = 'Year-end',
    when = 'only on the last day of the year or after it',
): Promise<void> {
    const end = await runner.query(`SELECT (${FY_DATE('end_date')})::text AS d FROM yearend WHERE yearcode = $1`, [yearCode]);
    const endDate: string | undefined = end?.[0]?.d;
    if (!endDate) throw new NotFoundException(`Financial Year with code '${yearCode}' not found`);
    let today: string | undefined = (await getWorkingDateText(runner)) ?? undefined;
    if (!today) today = (await runner.query(`SELECT CURRENT_DATE::text AS d`))?.[0]?.d;
    if (!today || endDate <= today) return;
    const rule = await runner.query(`SELECT value FROM system_configs WHERE key = 'RULE_YEAR_END_ALLOW_EARLY' AND "isActive" = true LIMIT 1`).catch(() => []);
    if (['true', '1', 'y'].includes(String(rule?.[0]?.value ?? '').toLowerCase())) {
        logger.warn(`${what} for Financial Year ${yearCode} allowed before its last day (${endDate}) by RULE_YEAR_END_ALLOW_EARLY`);
        return;
    }
    throw new BadRequestException({
        statusCode: 400,
        code: 'YEAR_NOT_ENDED',
        error: 'Bad Request',
        message: `Financial Year ${yearCode} has not ended: its last day is ${endDate} and the open working date is ${today}. ${what} can be run ${when}.`,
    });
}
