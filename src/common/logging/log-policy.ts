import * as fs from 'fs';
import * as path from 'path';

/**
 * ES-1170: the log policy a developer sets from Settings > Developer > Log Policy.
 * Stored in one small JSON file (log-policy.json, next to the backend, or LOG_POLICY_FILE). Anything not saved there
 * falls back to the .env value and then to the built-in default, so an install that never opens the window behaves
 * exactly as before. Read by the retention sweep every hour, by the SQL log (per request cap) and by the client-log writer.
 * Redaction is NOT part of the policy: it cannot be switched off from a screen.
 */
export interface LogPolicy {
  ordinaryDays: number; // service, combined, access logs
  errorDays: number; // error-DATE.log
  auditDays: number; // audit-DATE.log
  dbQueriesDays: number; // SQL log
  dbQueriesGb: number; // SQL log own budget
  totalGb: number; // whole logs folder
  clientLogMaxMb: number; // per desktop PC file
  sqlMaxPerRequest: number; // read statements logged per API call
}

export interface PolicyField {
  key: keyof LogPolicy;
  label: string;
  unit: 'days' | 'GB' | 'MB' | 'statements';
  min: number;
  max: number;
  envName: string;
  fallback: number;
  help: string;
}

/** min is the protected minimum: the window refuses a lower value so a mistake cannot remove the evidence a technician needs. */
export const POLICY_FIELDS: PolicyField[] = [
  { key: 'ordinaryDays', label: 'Service, combined and access logs', unit: 'days', min: 7, max: 3650, envName: 'LOG_MAX_AGE_DAYS', fallback: 60, help: 'How long ordinary log files are kept.' },
  { key: 'errorDays', label: 'Error log', unit: 'days', min: 7, max: 3650, envName: 'LOG_ERROR_MAX_AGE_DAYS', fallback: 60, help: 'How long the error log is kept.' },
  { key: 'auditDays', label: 'Audit log (who did what)', unit: 'days', min: 90, max: 3650, envName: 'LOG_AUDIT_MAX_AGE_DAYS', fallback: 365, help: 'At least 90 days; the audit trail is the last thing the size cap removes.' },
  { key: 'dbQueriesDays', label: 'SQL log', unit: 'days', min: 1, max: 60, envName: 'LOG_DB_QUERIES_MAX_AGE_DAYS', fallback: 3, help: 'The SQL log is the largest and the least useful after a few days.' },
  { key: 'dbQueriesGb', label: 'SQL log size budget', unit: 'GB', min: 0.2, max: 50, envName: 'LOG_DB_QUERIES_MAX_GB', fallback: 1, help: 'When the SQL log passes this, its oldest closed files are deleted first.' },
  { key: 'totalGb', label: 'Whole logs folder', unit: 'GB', min: 2, max: 500, envName: 'LOG_MAX_TOTAL_GB', fallback: 5, help: 'Over this, the oldest closed files go: SQL log first, audit and error last.' },
  { key: 'clientLogMaxMb', label: 'Desktop-app log per PC', unit: 'MB', min: 1, max: 500, envName: 'CLIENT_LOG_MAX_MB', fallback: 20, help: 'A PC file past this is rotated (3 old copies kept).' },
  { key: 'sqlMaxPerRequest', label: 'SQL read statements logged per API call', unit: 'statements', min: 5, max: 500, envName: 'LOG_SQL_MAX_PER_REQUEST', fallback: 40, help: 'Writes and errors are always logged; extra reads are counted, not written. Applies within a minute.' },
];

export function defaultLogPolicy(): LogPolicy {
  const out: Partial<LogPolicy> = {};
  for (const f of POLICY_FIELDS) {
    const env = Number(process.env[f.envName]);
    const v = Number.isFinite(env) && env > 0 ? env : f.fallback;
    out[f.key] = Math.min(f.max, Math.max(f.min, v));
  }
  return out as LogPolicy;
}

const policyFile = (): string => process.env.LOG_POLICY_FILE || path.join(process.cwd(), 'log-policy.json');

let cache: { at: number; value: LogPolicy } | undefined;
const CACHE_MS = 30_000;

function readSaved(): Partial<LogPolicy> {
  try {
    const raw = JSON.parse(fs.readFileSync(policyFile(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** The effective policy: saved values over the .env values over the defaults. Never throws. */
export function getLogPolicy(): LogPolicy {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = defaultLogPolicy();
  const saved = readSaved();
  for (const f of POLICY_FIELDS) {
    const v = Number((saved as any)[f.key]);
    if (Number.isFinite(v) && v >= f.min && v <= f.max) value[f.key] = v;
  }
  cache = { at: Date.now(), value };
  return value;
}

export function savedLogPolicy(): Partial<LogPolicy> {
  return readSaved();
}

export class PolicyValidationError extends Error {}

/** Validates a partial policy against the protected minimums and maximums. Unknown keys are refused. */
export function validatePolicyPatch(patch: unknown): Partial<LogPolicy> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new PolicyValidationError('Send an object with the settings to change.');
  const out: Partial<LogPolicy> = {};
  for (const [k, raw] of Object.entries(patch as Record<string, unknown>)) {
    const f = POLICY_FIELDS.find((x) => x.key === k);
    if (!f) throw new PolicyValidationError(`Unknown setting "${k}".`);
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new PolicyValidationError(`${f.label}: enter a number.`);
    if (v < f.min) throw new PolicyValidationError(`${f.label}: the lowest allowed value is ${f.min} ${f.unit}.`);
    if (v > f.max) throw new PolicyValidationError(`${f.label}: the highest allowed value is ${f.max} ${f.unit}.`);
    out[f.key] = v;
  }
  // the SQL log budget cannot be bigger than the whole folder
  const merged = { ...getLogPolicy(), ...out };
  if (merged.dbQueriesGb >= merged.totalGb) throw new PolicyValidationError('The SQL log size budget must be smaller than the whole logs folder limit.');
  return out;
}

/** Saves a validated patch (or clears everything when reset is true). Returns the new effective policy. */
export function saveLogPolicy(patch: Partial<LogPolicy>, reset = false): LogPolicy {
  const next = reset ? {} : { ...readSaved(), ...patch };
  const file = policyFile();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  cache = undefined;
  return getLogPolicy();
}
