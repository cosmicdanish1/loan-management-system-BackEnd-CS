import * as winston from 'winston';
import * as DailyRotateFile from 'winston-daily-rotate-file';
import * as path from 'path';
import { EventEmitter } from 'events';
import { ConfigService } from '@nestjs/config';
import { ClsServiceManager } from 'nestjs-cls';
import { REDACT_PATTERNS } from './redact';

// We deliberately pipe ~20 transports (6 shared + one DailyRotateFile per
// DOMAIN_FILES entry) into a single winston Logger. winston.createLogger()
// pipes each transport into the Logger stream, and stream.pipe() adds a
// 'data'/'end' listener on the source per destination — past Node's default
// cap of 10 that trips a spurious MaxListenersExceededWarning on boot, even
// though the transport count is fixed and never grows at runtime.
EventEmitter.defaultMaxListeners = Math.max(EventEmitter.defaultMaxListeners, 30);

// Service context → domain log file mapping
const SERVICE_DOMAIN_MAP: Record<string, string> = {
  // Scheduled jobs (ES-1159): their lines go to the file of the module they belong to
  DefaulterWarmUp: 'reports',
  SystemHealthMonitoringService: 'admin',
  DataConsistencyService: 'admin',

  // Auth domain
  AuthService: 'auth',
  AuthEnhancedService: 'auth',
  JwtStrategy: 'auth',
  LocalStrategy: 'auth',
  JwtAuthGuard: 'auth',
  PermissionsGuard: 'auth',
  RoleGuard: 'auth',
  HashPasswordService: 'auth',

  // Transaction domain
  TransactionApi: 'transactions', // per-call activity line from domain-activity.ts
  DemandImportService: 'transactions',
  VoucherService: 'transactions',
  PassTransactionService: 'transactions',
  JournalTransferService: 'transactions',
  CompulsoryDepositService: 'transactions',
  LedgerPostingService: 'transactions',
  DividendPaymentService: 'transactions', // dividend is on hold; key kept so it routes when the service gets a Logger
  MemberBalanceTransferService: 'transactions',
  ShortRecoveryService: 'transactions',
  DemandGenerationService: 'transactions',
  DemandReportService: 'transactions',

  // Loan domain
  LoanApi: 'loan', // per-call activity line from domain-activity.ts
  LoanApplicationService: 'loan',
  LoanEligibilityService: 'loan',
  LoanSanctionService: 'loan',
  LoanRepaymentService: 'loan',
  LoanSuretyService: 'loan',
  LoanQueryService: 'loan',
  LoanMonthEndService: 'loan',
  LoanPaymentFlagService: 'loan',
  LoanPositionService: 'loan',
  LoanEarlyClosureHoldService: 'loan',
  LoanReagreementService: 'loan',
  ReagreementDocumentService: 'loan',
  LoanRepaymentHoldService: 'loan',

  // Member domain
  MemberApi: 'member', // per-call activity line from domain-activity.ts
  MemberStatusService: 'member',
  MemberCompleteDetailService: 'member',
  SignatureService: 'member',
  MemberCrudService: 'member',
  MemberLookupService: 'member',
  MemberBalanceService: 'member',
  MemberAdminService: 'member',
  MemberFundsService: 'member',
  MemberLedgerService: 'member',

  // Interest domain
  InterestApi: 'interest', // per-call activity line from domain-activity.ts (rd/* and interest/*)
  LicenseApi: 'license', // per-call activity line from domain-activity.ts
  BackupApi: 'backup',
  AdminApi: 'admin', // per-call activity line from domain-activity.ts (admin/*)
  ReportApi: 'reports', // per-call activity lines for report windows
  NotificationApi: 'notification',
  MobileAuthApi: 'mobile', // member mobile app: its own file since ES-1152
  MobileApi: 'mobile',
  // Kova AI assistant (ES-1199, ES-1200): its own file; the registry's Logger context is "KovaToolRegistry"
  AiApi: 'ai',
  AiChatService: 'ai',
  KnowledgeService: 'ai',
  KovaDataService: 'ai',
  KovaAgentService: 'ai',
  KovaToolRegistry: 'ai',
  KovaToolRegistryService: 'ai',
  KovaExportService: 'ai',
  AuthApi: 'auth', // staff login, /auth/me, user list
  SearchApi: 'api',
  ClientLogsApi: 'client',
  HashPasswordsService: 'auth',
  SearchService: 'api',
  InterestService: 'interest',
  InterestRateUpdateService: 'interest',
  DepositService: 'interest',
  CertificateService: 'interest',

  // Day-end domain
  DayEndService: 'day-end',
  FinancialYearService: 'day-end',

  // Reports domain
  DepositReportsService: 'reports',
  LoanReportsService: 'reports',
  UtilityReportsService: 'reports',
  MemberReportsService: 'reports',
  CashBookReportsService: 'reports',
  DividendReportsService: 'reports',
  FinancialStatementsService: 'reports',
  ProfitDistributionService: 'reports',
  GeneralLedgerService: 'reports',
  ConsolidationService: 'reports',
  DayBookService: 'reports',
  PrintVoucherService: 'reports',
  JottingReportService: 'reports',
  CashBookService: 'reports',

  // Admin domain
  UserManagementService: 'admin',
  RoleManagementService: 'admin',
  SystemConfigService: 'admin',
  CastCategoryService: 'admin',
  SbAccountService: 'admin',
  OfficeService: 'admin',
  WingService: 'admin',
  DesignationService: 'admin',
  PassbookTemplateService: 'admin',
  CertificateTemplateService: 'admin',
  SaakhScoreService: 'admin',
  AdminService: 'admin',

  // Backup domain
  BackupService: 'backup',

  // License domain
  LicenseService: 'license',

  // Notification domain
  NotificationService: 'notification',

  // ES-1085: services that had writes but no logger
  RdLienService: 'transactions',
  RdMemberConfigService: 'transactions',
  RdBalanceEventsService: 'transactions',
  ReportHeadOrderService: 'admin',
  TermsService: 'admin',
  OnboardingService: 'admin',
  SessionService: 'mobile',
  MobileAuditService: 'mobile',
};

export const DOMAIN_FILES = [
  'auth', 'transactions', 'loan', 'member', 'interest',
  'day-end', 'reports', 'admin', 'backup', 'license', 'notification',
  // Cross-cutting domains: every DB query, every API call, every frontend event.
  'db-queries', 'api', 'client',
  // Member mobile app (ES-1152)
  'mobile',
  // Kova AI assistant (ES-1199)
  'ai',
];

const redactFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    for (const p of REDACT_PATTERNS) {
      info.message = (info.message as string).replace(p.regex, p.replacement);
    }
  }
  return info;
});

// Stamp every log record with the current request's correlation id (from the
// async-local store) so service, DB, and error logs can all be traced together.
// Skips records outside a request (bootstrap, migrations) and never overwrites
// an id a caller already set explicitly.
// Nest passes an empty stack list for error lines that have no stack; written as "stack":[null] it only confuses. (ES-1158)
const emptyStackFormat = winston.format((info) => {
  if (Array.isArray((info as any).stack) && (info as any).stack.every((s: unknown) => s === null || s === undefined || s === '')) delete (info as any).stack;
  return info;
});

const requestIdFormat = winston.format((info) => {
  if (!info.requestId) {
    try {
      const rid = ClsServiceManager.getClsService().getId();
      if (rid) info.requestId = rid;
    } catch {
      /* outside a request context (bootstrap, cron, migrations) — no id */
    }
  }
  return info;
});

// Only let TypeORM query logs into the db-queries file, so SQL (logged at debug)
// stays isolated there and doesn't flood the console or the combined file.
const typeormFilter = winston.format((info) =>
  String(info.context || '') === 'TypeORM' ? info : false,
);

// Isolate audit and HTTP-access entries into their own files. Without these,
// createRotateTransport('audit'/'http-access') had no filterFormat and every
// context ended up in both files, duplicating the combined log.
const auditFilter = winston.format((info) =>
  String(info.context || '') === 'Audit' ? info : false,
);
const httpAccessFilter = winston.format((info) =>
  String(info.context || '') === 'HttpAccess' ? info : false,
);

// combined.log is the "everything else" file: access lines and audit entries already have their own files, and
// repeating them here (with full bodies) doubled the daily log volume.
const notAccessOrAuditFilter = winston.format((info) => {
  const ctx = String(info.context || '');
  return ctx === 'HttpAccess' || ctx === 'Audit' ? false : info;
});

function getLogPath(configService: ConfigService): string {
  return configService.get('LOG_FILE_PATH', './logs');
}

function getLogLevel(configService: ConfigService): string {
  return configService.get('LOG_LEVEL', 'info');
}

function getMaxSize(configService: ConfigService): string {
  return configService.get('LOG_MAX_SIZE', '50m');
}

function getMaxDays(configService: ConfigService): string {
  return configService.get('LOG_RETENTION_DAYS', '60d');
}

function createRotateTransport(
  logPath: string,
  filename: string,
  level: string | undefined,
  maxSize: string,
  maxDays: string,
  filterFormat?: ReturnType<typeof winston.format>,
): DailyRotateFile {
  const formats = [
    ...(filterFormat ? [filterFormat()] : []),
    emptyStackFormat(),
    requestIdFormat(),
    winston.format.timestamp(),
    redactFormat(),
    winston.format.json(),
  ];
  const opts: DailyRotateFile.DailyRotateFileTransportOptions = {
    dirname: logPath,
    filename: `${filename}-%DATE%.log`,
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    maxSize,
    maxFiles: maxDays,
    format: winston.format.combine(...formats),
  };
  if (level) opts.level = level;
  return new DailyRotateFile(opts);
}

// Per-service domain transport — filters by context field
function createDomainTransport(
  logPath: string,
  domain: string,
  level: string,
  maxSize: string,
  maxDays: string,
): DailyRotateFile {
  const domainFilter = winston.format((info) => {
    const ctx = String(info.context || info.service || '');
    const mapped = SERVICE_DOMAIN_MAP[ctx];
    return mapped === domain ? info : false;
  });

  return new DailyRotateFile({
    dirname: path.join(logPath, 'services'),
    filename: `${domain}-%DATE%.log`,
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    level,
    maxSize,
    maxFiles: maxDays,
    format: winston.format.combine(
      domainFilter(),
      emptyStackFormat(),
      requestIdFormat(),
      winston.format.timestamp(),
      redactFormat(),
      winston.format.json(),
    ),
  });
}

export function createWinstonConfig(configService: ConfigService): winston.LoggerOptions {
  const logPath = getLogPath(configService);
  const logLevel = getLogLevel(configService);
  const maxSize = getMaxSize(configService);
  const maxDays = getMaxDays(configService);
  const isDev = configService.get('NODE_ENV', 'development') !== 'production';

  const transports: winston.transport[] = [
    // Console — pretty in dev, JSON in prod
    new winston.transports.Console({
      level: logLevel,
      format: isDev
        ? winston.format.combine(
            emptyStackFormat(),
            requestIdFormat(),
            winston.format.timestamp({ format: 'HH:mm:ss' }),
            winston.format.colorize(),
            redactFormat(),
            winston.format.printf(({ timestamp, level, message, context, requestId, ...meta }) => {
              const ctx = context ? `[${context}]` : '';
              const rid = requestId ? ` (${requestId})` : '';
              const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
              return `${timestamp} ${level} ${ctx}${rid} ${message}${extra}`;
            }),
          )
        : winston.format.combine(
            emptyStackFormat(),
            requestIdFormat(),
            winston.format.timestamp(),
            redactFormat(),
            winston.format.json(),
          ),
    }),

    // Combined — everything at the configured level (SQL debug is excluded here)
    createRotateTransport(logPath, 'combined', logLevel, maxSize, maxDays, notAccessOrAuditFilter),

    // Errors only
    createRotateTransport(logPath, 'error', 'error', maxSize, maxDays),

    // HTTP access — written by the access-log interceptor (context = 'HttpAccess')
    createRotateTransport(logPath, 'http-access', logLevel, maxSize, maxDays, httpAccessFilter),

    // DB queries — TypeORM SQL + results, captured at debug regardless of LOG_LEVEL
    createRotateTransport(logPath, 'db-queries', 'debug', maxSize, maxDays, typeormFilter),

    // Audit — written by audit service (context = 'Audit')
    createRotateTransport(logPath, 'audit', logLevel, '50m', '365d', auditFilter),
  ];

  // Per-domain service transports
  for (const domain of DOMAIN_FILES) {
    transports.push(createDomainTransport(logPath, domain, logLevel, maxSize, maxDays));
  }

  return {
    // Logger runs at debug so the db-queries transport can capture SQL; every
    // other transport filters up to LOG_LEVEL (info by default).
    level: 'debug',
    transports,
    handleExceptions: true,
    handleRejections: true,
    exitOnError: false,
  };
}

export { SERVICE_DOMAIN_MAP };
