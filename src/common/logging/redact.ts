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

/** A NUL (\u0000) cannot be stored in Postgres text/jsonb: one in a log value made the whole service_log insert fail. */
export function stripNul(text: string): string {
  return text.replace(/\u0000/g, '').replace(/%00/gi, '');
}

/** Query-string names that hold what a person typed to look something up (member names, numbers). */
const TYPED_TEXT_PARAMS = /([?&](?:q|query|search|searchterm|term|keyword|text)=)[^&#]*/gi;
const TYPED_TEXT_KEYS = new Set(['q', 'query', 'search', 'searchterm', 'term', 'keyword', 'text']);

/** The request URL with typed search text blanked out (the value is personal data and has no use in a log). */
export function redactUrl(url: unknown): string {
  return stripNul(String(url ?? '')).replace(TYPED_TEXT_PARAMS, '$1[REDACTED]');
}

/** The parsed query object with typed search text blanked out. */
export function redactQuery(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    out[k] = TYPED_TEXT_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : v;
  }
  return out;
}

/** SQL bind parameters for the log: a LIKE pattern (%text%) is what a person searched for, so its text is hidden. */
export function redactSqlParams<T>(params: T): T {
  if (!Array.isArray(params)) return params;
  return params.map((p) => (typeof p === 'string' && /^%.*%$/.test(p) ? '%[REDACTED]%' : p)) as unknown as T;
}
