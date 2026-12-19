import { ClsServiceManager, CLS_ID } from 'nestjs-cls';

/**
 * ES-1156: a scheduled job (cache warm-up, health check, alert check) has no HTTP request, so its SQL and log lines
 * carried no id ("-") and no per-request SQL cap applied. Running it inside its own context gives every run a job id
 * (job-<name>-<time>) that all its log lines and SQL carry, and the same cap on logged read queries as a request.
 */
export async function runAsJob<T>(name: string, fn: () => Promise<T>): Promise<T> {
  let cls;
  try {
    cls = ClsServiceManager.getClsService();
  } catch {
    return fn(); // no CLS available (unit tests): just run it
  }
  const id = `job-${name}-${Date.now().toString(36)}`;
  return cls.run(async () => {
    cls.set(CLS_ID, id);
    return fn();
  });
}
