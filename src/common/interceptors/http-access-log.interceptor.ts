import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
  StreamableFile,
  HttpException,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Request, Response } from 'express';
import { ClsServiceManager } from 'nestjs-cls';
import { ServiceLogService } from '../logging/service-log.service';
import { safeStringify } from '../logging/safe-stringify';
import { logDomainActivity, reasonOf } from '../logging/domain-activity';
import { bodyShape, isPersonalDataRoute, redactQuery, redactUrl } from '../logging/redact';
import { QueryFailedError } from 'typeorm';
import { GlobalExceptionFilter } from '../filters/global-exception.filter';
import { isExpectedRefusal, isQuietPoll } from '../logging/expected-error';

/** Largest request/response body (in characters of JSON) written to a log line. A full report response is often
 *  hundreds of KB: logging it whole made 191 calls produce ~37 MB of logs. Bigger bodies keep a short preview and
 *  their size, which is enough to tell what was returned; the data itself is in the database. */
const BODY_MAX_CHARS = Math.max(500, Number(process.env.LOG_BODY_MAX_CHARS) || 4000);
const PREVIEW_CHARS = 1000;

/** HTTP status of a thrown error: HttpException carries it; Express/body-parser errors use .status/.statusCode;
 *  anything else is a 500. Falls back to the response status only when it already is an error status. */
function statusOf(error: unknown, resStatus: number): number {
  if (error instanceof HttpException) return error.getStatus();
  // The exception filter turns these into a client answer; the access log must record the same status
  if (GlobalExceptionFilter.isPoolBusy(error)) return 503;
  if (error instanceof QueryFailedError) return GlobalExceptionFilter.statusForQueryError(error);
  const own = Number((error as any)?.status ?? (error as any)?.statusCode);
  if (Number.isInteger(own) && own >= 400 && own < 600) return own;
  return resStatus >= 400 ? resStatus : 500;
}

export function clipBody(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  const json = safeStringify(value);
  if (json.length <= BODY_MAX_CHARS) return value;
  return { _truncated: true, chars: json.length, preview: json.slice(0, PREVIEW_CHARS) };
}

@Injectable()
export class HttpAccessLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HttpAccess');

  constructor(private readonly serviceLog: ServiceLogService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const ctx = context.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    const start = Date.now();
    // Guards have run, so the signed-in user is known: remember it for audit events written deep in a service that
    // was only given 'system' (day-end button, backup, license, ...).
    try {
      const who = (req as any).user?.username;
      if (who) ClsServiceManager.getClsService().set('actor', String(who));
      // ES-1147: a search or lookup request: its SQL text parameters are what the person typed, so they are not logged.
      if (/\/(?:search|lookup)(?:\/|\?|$)/i.test(String(req.originalUrl).split('?')[0]) || redactUrl(req.originalUrl).includes('=[REDACTED]')) ClsServiceManager.getClsService().set('typedSearch', true);
    } catch { /* no request context */ }

    return next.handle().pipe(
      tap({
        next: (body) => {
          this.logRequest(req, res, start, body);
        },
        error: (err) => {
          this.logRequest(req, res, start, undefined, err);
        },
      }),
    );
  }

  private logRequest(req: Request, res: Response, start: number, responseBody?: unknown, error?: unknown): void {
    const duration = Date.now() - start;
    const user = (req as any).user?.username || 'anonymous';
    const isFile = responseBody instanceof StreamableFile;
    // On a failed call GlobalExceptionFilter has not set res.statusCode yet when this runs, so res.statusCode is
    // still 200/201 here. Take the status from the exception itself (ES-1087).
    const status = error ? statusOf(error, res.statusCode) : res.statusCode;
    // Tell GlobalExceptionFilter this request already has an access-log line, so it only adds one for calls that
    // were rejected before reaching an interceptor (guard 401/403, unknown route) and never writes a duplicate.
    (req as any).accessLogged = true;
    // Personal-data routes keep only field names and sizes. Other reads keep a short preview: a technician needs to see
    // what a failing screen got back, but not a whole list of members.
    const personal = isPersonalDataRoute(req.originalUrl);
    // ES-1153: an uploaded client-log batch is already stored once, in the client file and its own service_log rows; here only its size.
    const isClientLogs = /\/client-logs(\/|\?|$)/.test(req.originalUrl);
    const requestBody = isClientLogs ? { entries: Array.isArray((req.body as any)?.entries) ? (req.body as any).entries.length : undefined } : personal ? bodyShape(req.body) : clipBody(req.body);
    const response = isFile ? '[file stream]' : isClientLogs ? '[omitted: client-logs]' : personal ? bodyShape(responseBody) : clipBody(responseBody);

    const entry = {
      requestId: req.requestId,
      method: req.method,
      url: redactUrl(req.originalUrl),
      status,
      duration,
      user,
      clientIP: req.ip || req.socket?.remoteAddress,
      userAgent: req.headers['user-agent']?.substring(0, 100),
      requestBody,
      requestQuery: redactQuery(req.query),
      response,
      error: error instanceof Error ? error.message : error,
    };

    // File — full detail, JSON.stringify so redactFormat scrubs password/token/etc.
    // A handled client error (validation, duplicate, not found) is normal traffic: warn, no stack. Only 5xx is an error.
    const expectedRefusal = isExpectedRefusal(error);
    // A successful status poll is not logged (ES-1238); the request id header and any failure still are.
    if (!error && status < 400 && isQuietPoll(req.method, req.originalUrl)) return;
    if (error && status >= 500 && !expectedRefusal) {
      this.logger.error(safeStringify(entry), error instanceof Error ? error.stack : undefined);
    } else if (error || status >= 400) {
      this.logger.warn(safeStringify(entry));
    } else {
      this.logger.log(safeStringify(entry));
    }

    // One short line in the module's own domain file (success and rejection reason included).
    logDomainActivity({ method: req.method, url: req.originalUrl, status, duration, user, error: reasonOf(error), expected: expectedRefusal });

    // service_log DB row — one per API call.
    void this.serviceLog.record({
      service: 'api',
      requestId: req.requestId, // this request's own id, never the CLS one (stale after parser errors)
      level: status >= 500 && !expectedRefusal ? 'error' : status >= 400 ? 'warn' : 'info',
      action: `${req.method} ${req.route?.path || redactUrl(req.originalUrl)}`,
      message: redactUrl(req.originalUrl),
      userId: (req as any).user?.id,
      metadata: {
        status,
        duration,
        user,
        clientIP: req.ip || req.socket?.remoteAddress,
        requestBody,
        requestQuery: redactQuery(req.query),
        response,
        error: error instanceof Error ? error.message : error,
      },
    });
  }
}
