import * as crypto from 'crypto';
import { ClsServiceManager, CLS_ID } from 'nestjs-cls';

/**
 * One correlation id per request, decided as early as possible.
 *
 * ClsModule's middleware only runs after main.ts has registered the body parsers, so a malformed-JSON or oversize
 * body (400/413) failed inside the parser with no request id, and the log line reused the previous request's id
 * (ES-1086). This middleware is mounted in main.ts BEFORE the parsers: it honours a plain inbound X-Request-Id (it
 * ends up in log files, so only short A-Za-z0-9_.- tokens), otherwise mints one, puts it on req.requestId and echoes
 * it in the response header. ClsModule's idGenerator then reuses req.requestId, so both always agree.
 */
const SAFE_ID = /^[A-Za-z0-9_.-]{6,64}$/;

export function requestIdFor(req: any): string {
  if (req.requestId) return String(req.requestId);
  const inbound = String(req.headers?.['x-request-id'] ?? '');
  return SAFE_ID.test(inbound) ? inbound : `req-${crypto.randomBytes(6).toString('hex')}`;
}

export function earlyRequestId(req: any, res: any, next: () => void): void {
  req.requestId = requestIdFor(req);
  res.setHeader('X-Request-Id', req.requestId);
  // Enter a fresh CLS context now: when a body parser rejects, ClsModule's own middleware never runs and winston would
  // stamp the previous request's id on this request's lines.
  try {
    const cls = ClsServiceManager.getClsService();
    cls.enterWith();
    cls.set(CLS_ID, req.requestId);
  } catch { /* logging must never block a request */ }
  next();
}
