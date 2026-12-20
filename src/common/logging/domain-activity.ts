import { Logger } from '@nestjs/common';

/**
 * One short line per API call in the DOMAIN log file of the module it belongs to (logs/services/loan-DATE.log ...).
 *
 * Why: a technician reading the loan file used to see nothing for a successful case list or loan position, and the
 * reason a write was rejected only reached combined.log. Services only log what they choose to; this makes every call
 * visible in its own domain file with the request id, status, duration, user and (on failure) the reason.
 * Add a module by adding its URL prefix and a context name that SERVICE_DOMAIN_MAP routes to the right file.
 */
const ROUTES: Array<{ prefix: string; context: string }> = [
  { prefix: '/loans', context: 'LoanApi' },
  { prefix: '/loan-', context: 'LoanApi' },
  { prefix: '/transactions', context: 'TransactionApi' },
  { prefix: '/rd', context: 'InterestApi' },
  { prefix: '/interest', context: 'InterestApi' },
  { prefix: '/mobile/auth', context: 'MobileAuthApi' },
  { prefix: '/mobile', context: 'MobileApi' },
  { prefix: '/admin/mobile', context: 'MobileApi' },
  { prefix: '/admin', context: 'AdminApi' },
  { prefix: '/auth', context: 'AuthApi' },
  { prefix: '/search', context: 'SearchApi' },
  { prefix: '/client-logs', context: 'ClientLogsApi' },
  { prefix: '/reports', context: 'ReportApi' },
  { prefix: '/jotting-report', context: 'ReportApi' },
  { prefix: '/print-voucher', context: 'ReportApi' },
  { prefix: '/report-head-order', context: 'ReportApi' },
  { prefix: '/notifications', context: 'NotificationApi' },
  { prefix: '/notification-centre', context: 'NotificationApi' },
  { prefix: '/license', context: 'LicenseApi' },
  { prefix: '/backup', context: 'BackupApi' },
  { prefix: '/members', context: 'MemberApi' },
  { prefix: '/member-', context: 'MemberApi' },
  // ES-1176: screens that were missing, so a successful call left no line in any domain file
  { prefix: '/utilities', context: 'AdminApi' },
  { prefix: '/dashboard-', context: 'NotificationApi' },
  // ES-1199: Kova AI assistant calls had no per-call line and no domain file
  { prefix: '/ai-chat', context: 'AiApi' },
];

const loggers = new Map<string, Logger>();

function contextFor(url: string): string | undefined {
  const path = url.replace(/^\/api\/v\d+/, '').split('?')[0];
  return ROUTES.find((r) => path === r.prefix || path.startsWith(r.prefix.endsWith('-') ? r.prefix : r.prefix + '/') )?.context;
}

/** The useful reason of an HttpException: validation messages / errors / warnings lists, not the generic status text. */
export function reasonOf(error: unknown): string | undefined {
  if (error === undefined || error === null || error === '') return undefined;
  const resp: any = typeof (error as any)?.getResponse === 'function' ? (error as any).getResponse() : undefined;
  if (resp && typeof resp === 'object') {
    for (const k of ['message', 'errors', 'warnings']) {
      const v = resp[k];
      if (Array.isArray(v) && v.length) return v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ');
      if (typeof v === 'string' && v && v !== 'Bad Request Exception' && v !== 'Conflict Exception') return v;
    }
    if (Array.isArray(resp.warnings) && resp.warnings.length) return resp.warnings.join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

export function logDomainActivity(e: {
  method: string; url: string; status: number; duration: number; user: string; error?: unknown; expected?: boolean;
}): void {
  const ctx = contextFor(e.url);
  if (!ctx) return;
  let logger = loggers.get(ctx);
  if (!logger) { logger = new Logger(ctx); loggers.set(ctx, logger); }
  const reason = e.error ? ` reason=${e.error instanceof Error ? e.error.message : String(e.error)}`.slice(0, 400) : '';
  const line = `${e.method} ${e.url.split('?')[0]} -> ${e.status} ${e.duration}ms user=${e.user}${reason}`;
  if (e.status >= 500 && !e.expected) logger.error(line);
  else if (e.status >= 400) logger.warn(line);
  else logger.log(line);
}
