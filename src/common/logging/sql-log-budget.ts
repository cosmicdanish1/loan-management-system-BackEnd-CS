import { ClsServiceManager } from 'nestjs-cls';

/**
 * ES-1150: one API call can run hundreds of SELECTs (a pending-vouchers call logged 559 SQL lines, 320 KB). The SQL log
 * keeps the first LOG_SQL_MAX_PER_REQUEST queries of a request, then ONE note, then only what matters for finding a
 * bug: writes (INSERT/UPDATE/DELETE/DDL) and errors are always logged, extra reads are counted but not written.
 */
const MAX_PER_REQUEST = Math.max(5, Number(process.env.LOG_SQL_MAX_PER_REQUEST) || 40);
const WRITE = /^\s*(?:with\b[\s\S]*?\b)?(insert|update|delete|alter|create|drop|truncate|grant|revoke)\b/i;
const QUERY_TEXT_MAX = 1500;

export type SqlLogDecision = 'log' | 'log-and-note' | 'skip';

/** Decide whether this statement goes into the SQL log. Outside a request (boot, cron) everything is logged. */
export function sqlLogDecision(query: string): SqlLogDecision {
  if (WRITE.test(query)) return 'log';
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls.isActive()) return 'log';
    const n = (cls.get<number>('sqlReads') ?? 0) + 1;
    cls.set('sqlReads', n);
    if (n <= MAX_PER_REQUEST) return 'log';
    return n === MAX_PER_REQUEST + 1 ? 'log-and-note' : 'skip';
  } catch {
    return 'log';
  }
}

export const sqlLogLimit = (): number => MAX_PER_REQUEST;

/** A very long statement is cut: the start shows what it does, the rest is repeated column lists. */
export function clipQueryText(query: string): string {
  return query.length > QUERY_TEXT_MAX ? `${query.slice(0, QUERY_TEXT_MAX)}... [${query.length} chars]` : query;
}
