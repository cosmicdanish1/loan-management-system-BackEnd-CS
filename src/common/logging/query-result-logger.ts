import { Logger } from '@nestjs/common';
import { clipQueryText, sqlLogDecision, sqlLogLimit } from './sql-log-budget';
import { redactSqlParams } from './redact';
import { DataSource } from 'typeorm';
import { ServiceLogService } from './service-log.service';
import { safeStringify } from './safe-stringify';

/**
 * TypeORM's Logger interface only sees a query BEFORE it runs (see
 * TypeOrmWinstonLogger) — it has no hook for the result. To log "what came
 * back", we patch QueryRunner.prototype.query once, on the concrete driver
 * class TypeORM is actually using. Every QueryRunner instance TypeORM creates
 * afterwards (one per request/transaction) shares that prototype, so this
 * single patch covers every query — raw dataSource.query() calls, repository
 * .find()/.save(), and QueryBuilder — not just the ones in this codebase that
 * call dataSource.query() directly.
 */
let patched = false;

/** Rows of a result are clipped before they are logged: a report query can return thousands of rows, which is what
 *  made service_log_db_queries grow to 18-20 GB (ES-704/ES-747). The file keeps the first rows and the row count. */
const MAX_LOGGED_ROWS = 20;
const MAX_LOGGED_CHARS = 2000;
function clipRows(rows: unknown): unknown {
  if (Array.isArray(rows) && rows.length > MAX_LOGGED_ROWS) {
    return { _truncated: true, totalRows: rows.length, firstRows: rows.slice(0, MAX_LOGGED_ROWS) };
  }
  const json = safeStringify(rows);
  return json.length > MAX_LOGGED_CHARS ? { _truncated: true, chars: json.length, preview: json.slice(0, MAX_LOGGED_CHARS) } : rows;
}

/** SQL goes to the rotating db-queries FILE whenever DB_LOGGING=true. It is copied into the service_log TABLE only
 *  when DB_LOGGING_TO_DB=true: that table is dumped with every backup and was the cause of the 18 GB backups. */
const WRITE_TO_DB = String(process.env.DB_LOGGING_TO_DB || 'false').toLowerCase() === 'true';

/**
 * ServiceLogService.record() persists a log entry by running
 * `INSERT INTO service_log ...` via dataSource.query() — which is itself a
 * query, so it flows back through this same patched wrapper. Without this
 * guard, logging a query's result triggers another record() call to log the
 * INSERT that just logged it, which triggers another, forever: each level
 * embeds the previous entry as a bind parameter, so the payload roughly
 * doubles every recursion until the connection pool is exhausted. Every
 * query service_log itself issues (insert, purge, lookup) references the
 * table by name, so filtering on that name breaks the cycle without needing
 * any shared mutable state that concurrent requests could stomp on.
 */
function touchesServiceLog(query: string): boolean {
  return /service_log/i.test(query);
}

function extractRows(result: unknown): { rows: unknown; rowCount?: number } {
  if (Array.isArray(result)) {
    return { rows: result, rowCount: result.length };
  }
  if (result && typeof result === 'object') {
    const structured = result as { records?: unknown[]; raw?: unknown };
    if (Array.isArray(structured.records)) {
      return { rows: structured, rowCount: structured.records.length };
    }
  }
  return { rows: result };
}

/** True once the patched runner writes a result line per query (so TypeORM's own start line would be a duplicate). */
export let queryResultLoggingActive = false;

export async function patchQueryResultLogging(
  dataSource: DataSource,
  serviceLog: ServiceLogService,
): Promise<void> {
  if (patched) return;

  const logger = new Logger('TypeORM');
  const runner = dataSource.createQueryRunner();
  const proto = Object.getPrototypeOf(runner);
  try {
    await runner.release();
  } catch {
    /* best effort — connection may not have been acquired yet */
  }

  if (typeof proto.query !== 'function' || proto.__queryResultLoggingPatched) {
    return;
  }
  patched = true;
  queryResultLoggingActive = true;
  proto.__queryResultLoggingPatched = true;

  const originalQuery = proto.query;

  proto.query = async function patchedQuery(this: unknown, ...args: unknown[]) {
    const [query, parameters] = args as [string, unknown[] | undefined];
    const start = Date.now();
    try {
      const result = await originalQuery.apply(this, args);
      const duration = Date.now() - start;
      const { rows, rowCount } = extractRows(result);

      // service_log's own INSERT/purge statements are skipped in the file too: they only echo the logger itself.
      const decision = touchesServiceLog(query) ? 'skip' : sqlLogDecision(query);
      if (decision === 'log-and-note') {
        logger.debug(safeStringify({ type: 'sql_limit', note: `More than ${sqlLogLimit()} read queries in this request: the rest are not written (writes and errors always are)` }));
      }
      if (decision !== 'skip') {
        logger.debug(
          safeStringify({ type: 'query_result', query: clipQueryText(query), params: redactSqlParams(parameters), duration, rowCount, result: clipRows(rows) }),
        );
      }

      if (WRITE_TO_DB && !touchesServiceLog(query)) {
        void serviceLog.record({
          service: 'db-queries',
          level: 'info',
          action: 'QUERY',
          message: query,
          metadata: { params: redactSqlParams(parameters), duration, rowCount, result: clipRows(rows) },
        });
      }

      return result;
    } catch (err) {
      const duration = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);

      // The TypeORM logger already writes the failed statement at error level (query_error); this copy is for anyone at debug. (ES-1158)
      logger.debug(
        safeStringify({ type: 'query_result_error', query: clipQueryText(query), params: redactSqlParams(parameters), duration, error: message }),
      );

      if (WRITE_TO_DB && !touchesServiceLog(query)) {
        void serviceLog.record({
          service: 'db-queries',
          level: 'error',
          action: 'QUERY_ERROR',
          message: query,
          metadata: { params: redactSqlParams(parameters), duration, error: message },
        });
      }

      throw err;
    }
  };
}
