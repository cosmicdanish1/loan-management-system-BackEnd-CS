/**
 * ES-1239: a refusal the system chose on purpose (the administrator switched a feature off, the server is paused to protect
 * itself) is answered with a 5xx for the caller but is not a fault. Its response body carries `expected: true`; the log
 * writers then use warn, not error, so error-DATE.log only holds real faults.
 */
/**
 * ES-1238: status screens ask the same question every few seconds (the Kova load panel polls every 5 s). A successful poll
 * is not written to the access log, the module file or service_log; a failed poll still is.
 */
export function isQuietPoll(method: string, url: string): boolean {
  return method === 'GET' && /\/ai-chat\/kova\/load(\/me)?(\?|$)/.test(url);
}

export function isExpectedRefusal(error: unknown): boolean {
  try {
    const resp = typeof (error as any)?.getResponse === 'function' ? (error as any).getResponse() : undefined;
    return !!resp && typeof resp === 'object' && resp.expected === true;
  } catch { return false; }
}
