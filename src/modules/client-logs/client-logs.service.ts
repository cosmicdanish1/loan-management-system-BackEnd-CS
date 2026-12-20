import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { ServiceLogService } from '../../common/logging/service-log.service';
import { redactText } from '../../common/logging/redact';
import { getLogPolicy } from '../../common/logging/log-policy';

/** Frontend logs bypass winston (they're written directly to file/DB), so they
 *  need their own pass through the same password/token/aadhaar/pan patterns
 *  before anything touches disk or Postgres — e.g. a failed login's request
 *  body still carries the plaintext password at this point. */
function redactData(data: unknown): unknown {
  if (data === undefined || data === null) return data;
  try {
    return JSON.parse(redactText(JSON.stringify(data)));
  } catch {
    return data;
  }
}

/** ES-1125: a value written into the one-line-per-entry file must stay on one line: a newline would start a fake entry
 *  (with its own timestamp and level) that looks genuine. Line breaks and other control characters are written as text. */
export function oneLine(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return ' ';
    return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

/** ES-1125: the free-form data of an entry is capped (this route is public, 100 entries x up to 5 MB each was possible). */
const MAX_DATA_CHARS = Math.max(1000, Number(process.env.CLIENT_LOG_MAX_DATA_BYTES) || 8192);
/** ES-1202: an API-call entry for the Kova AI routes keeps no request or response body, whatever an older client sent. */
export function dropAiChatBodies(message: unknown, data: any): any {
  if (!/^API \w+ \S*\/ai-chat(\/|\?|\s|$)/.test(String(message ?? '')) || !data || typeof data !== 'object') return data;
  const out = { ...data };
  if ('requestBody' in out) out.requestBody = '[omitted: ai-chat]';
  if ('responseBody' in out) out.responseBody = '[omitted: ai-chat]';
  return out;
}

export function limitData(data: unknown): unknown {
  if (data === undefined || data === null) return data;
  let json: string;
  try {
    json = JSON.stringify(data) ?? '';
  } catch {
    return { _unserialisable: true };
  }
  if (json.length <= MAX_DATA_CHARS) return data;
  // keep the request id (it is how a technician finds the entry) even when the rest is cut
  const id = ClientLogsService.requestIdOf(data);
  return { _truncated: true, chars: json.length, ...(id ? { requestId: id } : {}), preview: json.slice(0, 500) };
}

/** The ids the desktop app itself generates: web-<uuid>. Anything else sent by an anonymous caller is not used as a row id. */
const CLIENT_ID = /^web-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Most service_log rows one upload can create (the file keeps every line). */
const MAX_DB_ROWS_PER_UPLOAD = 50;

@Injectable()
export class ClientLogsService {
  private readonly logger = new Logger(ClientLogsService.name);
  private readonly logDir: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly serviceLog: ServiceLogService,
  ) {
    this.logDir = path.join(
      this.configService.get('LOG_FILE_PATH', './logs'),
      'clients',
    );
    this.ensureDir();
  }

  private ensureDir(): void {
    try {
      if (!fs.existsSync(this.logDir)) {
        fs.mkdirSync(this.logDir, { recursive: true });
      }
    } catch (err) {
      this.logger.error(`Failed to create client logs directory: ${err}`);
    }
  }

  /** The correlation id of the API call a frontend log entry describes (set by rendererLogger.apiCall), if any. */
  static requestIdOf(data: unknown): string | undefined {
    const id = data && typeof data === 'object' ? (data as { requestId?: unknown }).requestId : undefined;
    return typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : undefined;
  }

  /** Per-PC client logs used to grow forever (one file hit 212 MB). Past MAX_BYTES the file is shifted to .1/.2/.3
   *  and the oldest is dropped, so each hostname keeps roughly MAX_BYTES * (KEEP + 1) at most. */
  private async rotateIfNeeded(logFile: string): Promise<void> {
    const MAX_BYTES = getLogPolicy().clientLogMaxMb * 1024 * 1024; // ES-1170: from the saved log policy
    const KEEP = 3;
    let size = 0;
    try {
      size = (await fs.promises.stat(logFile)).size;
    } catch {
      return; // no file yet
    }
    if (size < MAX_BYTES) return;
    await fs.promises.rm(`${logFile}.${KEEP}`, { force: true });
    for (let i = KEEP - 1; i >= 1; i--) {
      await fs.promises.rename(`${logFile}.${i}`, `${logFile}.${i + 1}`).catch(() => undefined);
    }
    await fs.promises.rename(logFile, `${logFile}.1`);
  }

  async writeClientLogs(
    hostname: string,
    entries: Array<{
      level: string;
      route: string;
      message: string;
      timestamp: string;
      data?: any;
    }>,
    uploadRequestId?: string,
  ): Promise<void> {
    const safeHostname = hostname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const logFile = path.join(this.logDir, `${safeHostname}.log`);

    const redacted = entries.map((e) => ({ ...e, data: limitData(redactData(dropAiChatBodies(e.message, e.data))) }));

    const lines = redacted
      .map((e) => {
        const data = e.data ? ` ${JSON.stringify(e.data)}` : '';
        return `[${oneLine(e.timestamp)}] [${oneLine(e.level)}] [${oneLine(redactText(String(e.route ?? '')))}] ${oneLine(redactText(e.message))}${data}`;
      })
      .join('\n') + '\n';

    try {
      await this.rotateIfNeeded(logFile);
      await fs.promises.appendFile(logFile, lines, 'utf-8');
    } catch (err) {
      this.logger.error(`Failed to write client logs for ${safeHostname}: ${err}`);
    }

    // Mirror every entry into service_log so frontend activity is queryable
    // alongside backend events (same request_id tracing, same retention job).
    // ES-1091: service_log is capped (1 GB) and client rows were 40% of it, most of them plain console info lines with
    // no request id. The per-PC file keeps EVERY line; the table keeps what a technician searches by: warnings,
    // errors and entries that describe an API call (they carry their own request id). Every row gets an id: the
    // entry's own, else the id of the upload request itself, so no row is unreachable by id.
    let dbRows = 0;
    for (const e of redacted) {
      // a caller-chosen id is used only when it has the shape the desktop app generates; the row is marked as unverified
      const claimed = ClientLogsService.requestIdOf(e.data);
      const ownId = claimed && CLIENT_ID.test(claimed) ? claimed : undefined;
      if (!ownId && e.level !== 'error' && e.level !== 'warn') continue;
      if (++dbRows > MAX_DB_ROWS_PER_UPLOAD) break;
      void this.serviceLog.record({
        service: 'client',
        level: e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info',
        action: oneLine(e.route).slice(0, 80),
        requestId: ownId ?? uploadRequestId,
        message: oneLine(redactText(e.message)),
        metadata: { hostname, unverified: true, ...(e.data && typeof e.data === 'object' ? e.data : { data: e.data }) },
      });
    }
  }
}
