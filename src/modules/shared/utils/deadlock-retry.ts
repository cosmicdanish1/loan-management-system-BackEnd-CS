/**
 * ES-1138: two postings that lock the same rows in a different order can make PostgreSQL abort one of them with
 * "deadlock detected" (SQLSTATE 40P01). Nothing was written (the transaction rolled back), so running the whole operation
 * again is safe and the user never sees a 500. Only deadlocks (and serialization failures, 40001) are retried.
 */
export function isDeadlock(e: any): boolean {
  const code = e?.code ?? e?.driverError?.code;
  if (code === '40P01' || code === '40001') return true;
  return /deadlock detected/i.test(String(e?.message ?? ''));
}

export async function withDeadlockRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 60): Promise<T> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isDeadlock(e) || i === attempts - 1) throw e;
      // a short, different pause per attempt so the two competing postings do not collide again at once
      await new Promise((r) => setTimeout(r, baseDelayMs * (i + 1) + Math.floor(Math.random() * baseDelayMs)));
    }
  }
  throw last;
}
