import { Injectable, Logger } from '@nestjs/common';
import { ServiceLogService } from './service-log.service';
import { ClsServiceManager } from 'nestjs-cls';

export type AuditAction =
  | 'LOGIN'
  | 'LOGIN_FAILED'
  | 'LOGOUT'
  | 'VOUCHER_CREATED'
  | 'VOUCHER_PASSED'
  | 'VOUCHER_REVERSED'
  | 'VOUCHER_REJECTED'
  | 'LOAN_APPLIED'
  | 'LOAN_SANCTIONED'
  | 'LOAN_REPAID'
  | 'FD_OPENED'
  | 'FD_CLOSED'
  | 'RD_OPENED'
  | 'SB_OPENED'
  | 'MEMBER_CREATED'
  | 'MEMBER_UPDATED'
  | 'MEMBER_STATUS_CHANGED'
  | 'DAY_END_RUN'
  | 'INTEREST_POSTED'
  | 'INTEREST_REVERSED'
  | 'BACKUP_TAKEN'
  | 'BACKUP_RESTORED'
  | 'LICENSE_ACTIVATED'
  | 'USER_CREATED'
  | 'USER_DISABLED'
  | 'PASSWORD_CHANGED'
  | 'ROLE_CREATED'
  | 'ROLE_UPDATED'
  | 'JOURNAL_TRANSFER'
  | 'DEMAND_GENERATED'
  | 'FINANCIAL_YEAR_CLOSED'
  | 'BALANCE_TRANSFER'
  | 'CONFIG_CHANGED'
  | 'MEMBER_OFFICE_CHANGED'
  | 'MEMBER_BALANCE_CHANGED'
  | 'RD_INSTALMENT_PAID'
  | 'BACKUP_FAILED'
  | 'BACKUP_DELETED'
  // ES-1207: Kova AI assistant
  | 'KOVA_EXPORT_CREATED'
  | 'KOVA_HISTORY_DELETED'
  | 'KOVA_BACKUP_SWITCH_CHANGED'
  | 'KOVA_HISTORY_DAYS_CHANGED'
  | 'KOVA_FEEDBACK_FIXED'
  | 'KOVA_FLAGGED'
  | 'KOVA_UNBLOCKED'
  | 'KOVA_FEEDBACK_IGNORED'
  | 'KOVA_CORRECTION_REMOVED'
  | 'KOVA_KNOWLEDGE_RELOADED'
  | 'KOVA_SETTINGS_CHANGED'
  | 'KOVA_SETUP_ACTION';

/** Route each audit action to the service partition it belongs to. */
const ACTION_DOMAIN: Record<AuditAction, string> = {
  LOGIN: 'auth',
  LOGIN_FAILED: 'auth',
  LOGOUT: 'auth',
  USER_CREATED: 'admin',
  USER_DISABLED: 'admin',
  PASSWORD_CHANGED: 'admin',
  ROLE_CREATED: 'admin',
  ROLE_UPDATED: 'admin',
  VOUCHER_CREATED: 'transactions',
  VOUCHER_PASSED: 'transactions',
  VOUCHER_REVERSED: 'transactions',
  VOUCHER_REJECTED: 'transactions',
  JOURNAL_TRANSFER: 'transactions',
  DEMAND_GENERATED: 'transactions',
  BALANCE_TRANSFER: 'transactions',
  LOAN_APPLIED: 'loan',
  LOAN_SANCTIONED: 'loan',
  LOAN_REPAID: 'loan',
  FD_OPENED: 'interest',
  FD_CLOSED: 'interest',
  RD_OPENED: 'interest',
  SB_OPENED: 'interest',
  INTEREST_POSTED: 'interest',
  INTEREST_REVERSED: 'interest',
  MEMBER_CREATED: 'member',
  MEMBER_UPDATED: 'member',
  MEMBER_STATUS_CHANGED: 'member',
  DAY_END_RUN: 'day-end',
  FINANCIAL_YEAR_CLOSED: 'day-end',
  BACKUP_TAKEN: 'backup',
  CONFIG_CHANGED: 'admin',
  MEMBER_OFFICE_CHANGED: 'member',
  MEMBER_BALANCE_CHANGED: 'member',
  RD_INSTALMENT_PAID: 'interest',
  BACKUP_FAILED: 'backup',
  BACKUP_DELETED: 'backup',
  BACKUP_RESTORED: 'backup',
  LICENSE_ACTIVATED: 'license',
  KOVA_EXPORT_CREATED: 'ai',
  KOVA_HISTORY_DELETED: 'ai',
  KOVA_BACKUP_SWITCH_CHANGED: 'ai',
  KOVA_HISTORY_DAYS_CHANGED: 'ai',
  KOVA_FEEDBACK_FIXED: 'ai',
  KOVA_FLAGGED: 'ai',
  KOVA_UNBLOCKED: 'ai',
  KOVA_FEEDBACK_IGNORED: 'ai',
  KOVA_CORRECTION_REMOVED: 'ai',
  KOVA_KNOWLEDGE_RELOADED: 'ai',
  KOVA_SETTINGS_CHANGED: 'ai',
  KOVA_SETUP_ACTION: 'ai',
};

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger('Audit');

  /** ES-910: the running instance, so services that cannot easily inject it (or are built by hand in scripts) can still leave an audit row. */
  static instance: AuditLogService | null = null;

  /** Never throws: an audit write must not break the action it records. */
  static record(action: AuditAction, user: string, details: string, meta?: { clientIP?: string; requestId?: string; memberNo?: string; amount?: number }): void {
    try { AuditLogService.instance?.log(action, user, details, meta); } catch { /* ignore */ }
  }

  constructor(private readonly serviceLog: ServiceLogService) {
    AuditLogService.instance = this;
  }

  log(
    action: AuditAction,
    user: string,
    details: string,
    meta?: { clientIP?: string; requestId?: string; memberNo?: string; amount?: number },
  ): void {
    // A service that only knew 'system' (or nothing) gets the signed-in user of the current request, if any.
    if (!user || user === 'system') {
      try { user = ClsServiceManager.getClsService().get('actor') ?? user ?? 'system'; } catch { /* outside a request: scheduled job */ }
    }

    // The address the request came from, when the caller did not give one (login, config and other events).
    if (!meta?.clientIP) {
      try {
        const ip = ClsServiceManager.getClsService().get('clientIP');
        if (ip) meta = { ...(meta ?? {}), clientIP: String(ip) };
      } catch { /* outside a request */ }
    }

    // 1) File (audit-*.log) — existing behaviour, unchanged.
    this.logger.log(
      JSON.stringify({
        action,
        user,
        details,
        ...meta,
        timestamp: new Date().toISOString(),
      }),
    );

    // 2) Structured DB row in the matching service partition (request_id auto-filled).
    //    Fire-and-forget: record() swallows its own errors, so audit never breaks.
    void this.serviceLog.record({
      service: ACTION_DOMAIN[action] ?? 'other',
      level: action.endsWith('_FAILED') ? 'warn' : 'info',
      action,
      message: details,
      metadata: { user, ...meta },
    });
  }
}
