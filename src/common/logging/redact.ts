import { ClsServiceManager } from 'nestjs-cls';

// Shared PII/secret redaction — used by both the winston redactFormat (for
// backend-originated logs) and ClientLogsService (for frontend logs, which
// bypass winston entirely and are written directly to file + service_log).
export const REDACT_PATTERNS = [
  // Secret-looking fields, whatever the quoting: "k":"v", 'k':'v' and unquoted k=v (form / query string).
  // The key may carry a prefix (refreshToken, accessToken, client_secret); otp, pin, mpin and the
  // auth code are matched as whole words so ordinary words that merely end in "pin" are left alone.
  {
    regex: /(["']?\b(?:[\w-]*(?:password|passwd|token|secret)|otp|pin|mpin|auth[-_ ]?code|x-auth-code)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"']+)/gi,
    replacement: '$1"[REDACTED]"',
  },
  { regex: /("?aadhaar"?\s*[:=]\s*)"?\d{4}\s?\d{4}\s?\d{4}"?/gi, replacement: '$1"[REDACTED]"' },
  { regex: /("?pan"?\s*[:=]\s*)"?[A-Z]{5}\d{4}[A-Z]"?/gi, replacement: '$1"[REDACTED]"' },
  // Bank-account and card numbers given as a field (bankAccount, bank_acc_no, cardNo). The society's own account
  // numbers (acc_no, accountNo) are deliberately NOT redacted: support needs them to trace a posting.
  {
    regex: /(["']?\b(?:[\w-]*(?:bank[-_ ]?acc\w*|card[-_ ]?(?:no|number)))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"']+)/gi,
    replacement: '$1"[REDACTED]"',
  },
  // Phone numbers given as a field (mobile, phone, mob_no, contact_no)
  {
    regex: /(["']?\b(?:[\w-]*(?:mobile|phone|mob[-_ ]?no|contact[-_ ]?no|whatsapp))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"']+)/gi,
    replacement: '$1"[REDACTED]"',
  },
  // An Authorization header written without the word Bearer (Basic xxx, raw token)
  { regex: /(["']?authorization["']?\s*[:=]\s*)(?!"?Bearer\s)(?:Basic\s+[^\s&,;}"']+|"[^"]*"|'[^']*'|[^\s&,;}"']+)/gi, replacement: '$1"[REDACTED]"' },
  { regex: /Bearer\s+[A-Za-z0-9\-._~+\/]+=*/g, replacement: 'Bearer [REDACTED]' },
];

export function redactText(text: string): string {
  let out = text;
  for (const p of REDACT_PATTERNS) {
    out = out.replace(p.regex, p.replacement);
  }
  return out;
}

/** ES-1148: a field NAME that always holds a secret or personal identifier, whatever the value looks like. */
const SENSITIVE_FIELD = /(?:(?:password|passwd|token|secret)$|^otp$|^pin$|mpin|auth[-_ ]?code|aadhaa?r|^pan$|bank[-_ ]?acc|card[-_ ]?(?:no|number)|mobile|phone|mob[-_ ]?no|contact[-_ ]?no|whatsapp|^authorization$)/i;
export function isSensitiveField(key: string): boolean { return SENSITIVE_FIELD.test(key); }

/** A NUL (\u0000) cannot be stored in Postgres text/jsonb: one in a log value made the whole service_log insert fail. */
export function stripNul(text: string): string {
  return text.replace(/\u0000/g, '').replace(/%00/gi, '');
}

/** Query-string names that hold what a person typed to look something up (member names, numbers). */
// ES-1147: not only q/query/search: any name that holds a person's name, address, phone, e-mail or ID number, or search text.
const TYPED_TEXT_KEY = /^(?:q|query|term|keyword|text)$|search|name|address|e-?mail|mobile|phone|aadhaa?r|^pan$/i;
const TYPED_TEXT_PARAMS = /([?&])([^=&#]+)=([^&#]*)/g;
const TYPED_TEXT_KEYS = { has: (k: string) => TYPED_TEXT_KEY.test(k) };

/** The request URL with typed search text blanked out (the value is personal data and has no use in a log). */
export function redactUrl(url: unknown): string {
  return stripNul(String(url ?? '')).replace(TYPED_TEXT_PARAMS, (m, sep: string, key: string, _v: string) => (TYPED_TEXT_KEY.test(decodeURIComponent(key.replace(/\+/g, ' ')).toLowerCase()) ? `${sep}${key}=[REDACTED]` : m));
}

/** The parsed query object with typed search text blanked out. */
export function redactQuery(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    out[k] = TYPED_TEXT_KEYS.has(k) ? '[REDACTED]' : v;
  }
  return out;
}

/** SQL bind parameters for the log: a LIKE pattern (%text%) is what a person searched for, so its text is hidden. */
export function redactSqlParams<T>(params: T): T {
  if (!Array.isArray(params)) return params;
  // ES-1147: on a search / lookup request every text parameter is what the person typed, even without % around it.
  let search = false;
  try { search = ClsServiceManager.getClsService().get('typedSearch') === true; } catch { /* no request context */ }
  return params.map((p) => (typeof p === 'string' && /^%.*%$/.test(p) ? '%[REDACTED]%' : search && typeof p === 'string' ? '[REDACTED]' : p)) as unknown as T;
}

/** Routes whose request/response bodies hold members' personal data (names, addresses, dates of birth, report rows).
 *  The access log keeps only the SHAPE of those bodies, never the values (ES-1145). */
const PERSONAL_DATA_ROUTES = /^\/(?:api\/v\d+\/)?(?:members?(?:-|\/|\?|$)|member-|mobile|admin\/mobile|search|reports|jotting-report|print-voucher|notice|communication|onboarding|ai-chat|staff-app|staff-phones)/i; // ES-1201: Kova questions and answer rows are personal data
export function isPersonalDataRoute(url: unknown): boolean {
  return PERSONAL_DATA_ROUTES.test(String(url ?? '').split('?')[0]);
}

/** Field names with the kind and size of each value: enough to see what was sent or returned, nothing a person typed. */
export function bodyShape(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return `[text:${value.length}]`;
  if (typeof value === 'number' || typeof value === 'boolean') return typeof value;
  if (typeof value !== 'object') return typeof value;
  if (depth > 3) return '[nested]';
  if (Array.isArray(value)) return { _array: value.length, first: value.length ? bodyShape(value[0], depth + 1) : undefined };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = bodyShape(v, depth + 1);
  return out;
}
