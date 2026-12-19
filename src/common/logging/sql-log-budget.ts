import { ClsServiceManager } from 'nestjs-cls';
import { getLogPolicy } from './log-policy';

/**
 * ES-1150: one API call can run hundreds of SELECTs (a pending-vouchers call logged 559 SQL lines, 320 KB). The SQL log
 * keeps the first LOG_SQL_MAX_PER_REQUEST queries of a request, then ONE note, then only what matters for finding a
 * bug: writes (INSERT/UPDATE/DELETE/DDL) and errors are always logged, extra reads are counted but not written.
 */
const maxPerRequest = (): number => getLogPolicy().sqlMaxPerRequest; // ES-1170: set in the Log Policy window
const WRITE = /^\s*(?:with\b[\s\S]*?\b)?(insert|update|delete|alter|create|drop|truncate|grant|revoke)\b/i;
const QUERY_TEXT_MAX = 1500;

export type SqlLogDecision = 'log' | 'log-and-note' | 'skip';

/** Background work with no context at all (a timer nobody wrapped in runAsJob): at most this many reads per minute. */
const BACKGROUND_READS_PER_MINUTE = Math.max(5, Number(process.env.LOG_SQL_MAX_BACKGROUND_PER_MINUTE) || 30);
let bgWindowStart = 0;
let bgReads = 0;
function backgroundDecision(): SqlLogDecision {
  const now = Date.now();
  if (now - bgWindowStart > 60_000) { bgWindowStart = now; bgReads = 0; }
  bgReads++;
  if (bgReads <= BACKGROUND_READS_PER_MINUTE) return 'log';
  return bgReads === BACKGROUND_READS_PER_MINUTE + 1 ? 'log-and-note' : 'skip';
}

/** Decide whether this statement goes into the SQL log. Outside a request (boot, cron) everything is logged. */
export function sqlLogDecision(query: string): SqlLogDecision {
  if (WRITE.test(query)) return 'log';
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls.isActive()) return backgroundDecision();
    const n = (cls.get<number>('sqlReads') ?? 0) + 1;
    cls.set('sqlReads', n);
    const max = maxPerRequest();
    if (n <= max) return 'log';
    return n === max + 1 ? 'log-and-note' : 'skip';
  } catch {
    return 'log';
  }
}

export const sqlLogLimit = (): number => maxPerRequest();

/** A very long statement is cut: the start shows what it does, the rest is repeated column lists. */
export function clipQueryText(query: string): string {
  return query.length > QUERY_TEXT_MAX ? `${query.slice(0, QUERY_TEXT_MAX)}... [${query.length} chars]` : query;
}
