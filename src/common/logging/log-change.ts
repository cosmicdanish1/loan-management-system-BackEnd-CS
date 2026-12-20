import { Logger } from '@nestjs/common';
import { AuditLogService, AuditAction } from './audit.service';

/**
 * ES-1085: one call for "this service changed data": a line in the service's own domain log file (with the request id) and an
 * audit entry (who, from where). The user and address come from the request context. Never throws and never carries
 * personal data: pass ids and names of records, not what a person typed in a note or search box.
 */
export function logChange(logger: Logger, what: string, action: AuditAction = 'CONFIG_CHANGED'): void {
  try { logger.log(what); } catch { /* logging never breaks the action */ }
  AuditLogService.record(action, 'system', what);
}
