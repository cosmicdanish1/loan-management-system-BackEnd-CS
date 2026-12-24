import * as fs from 'fs';
import * as path from 'path';
import * as v8 from 'v8';
import { Logger } from '@nestjs/common';

/**
 * ES-1175: why did the backend stop? A normal stop (Ctrl+C, window closed, service stop) and a crash now leave a line in
 * logs/process-lifecycle.log and in the app log. A forced kill or a power cut cannot write anything, so at the next start
 * the previous run is checked: a "boot" line with no "exit" line after it, plus the last heartbeat, says it was killed.
 * Written synchronously on purpose: a process that is exiting cannot wait for winston to flush.
 */
const HEARTBEAT_MS = 60_000;
const MAX_FILE_BYTES = 1024 * 1024;
/** ES-1255: a request that never ends must not keep a stopping backend alive. */
const SHUTDOWN_LIMIT_MS = 10_000;

/** ES-1178: memory in MB, so a process that grows until it is killed shows it in the last heartbeat. */
function memorySnapshot(): Record<string, number> {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1048576);
  return { rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed), heapLimitMb: mb(v8.getHeapStatistics().heap_size_limit), externalMb: mb(m.external) };
}

export function installProcessLifecycleLogging(logDir: string, logger: Logger): void {
  const file = path.join(logDir, 'process-lifecycle.log');
  const beat = path.join(logDir, 'process-heartbeat.json');
  const started = Date.now();
  const pid = process.pid;

  const write = (event: string, extra: Record<string, unknown> = {}): void => {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      try { if (fs.statSync(file).size > MAX_FILE_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* no file yet */ }
      fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event, pid, uptimeSeconds: Math.round((Date.now() - started) / 1000), ...extra }) + '\n');
    } catch { /* logging must never break shutdown */ }
  };

  // ES-1178: a V8 heap abort (out of memory) runs no JS handler. Ask Node to write a diagnostic report for it instead.
  try {
    process.report.directory = logDir;
    process.report.reportOnFatalError = true;
  } catch { /* report API not available: keep going */ }

  // Was the previous run closed properly? Last "boot" with no "exit" after it = forced kill, crash without a handler, or power loss.
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : undefined;
    if (last && last.event === 'boot') {
      let seen = '';
      let lastMemory: unknown = null;
      try { const b = JSON.parse(fs.readFileSync(beat, 'utf8')); seen = b.time ?? ''; lastMemory = b.memory ?? null; } catch { /* no heartbeat */ }
      let fatalReport: string | null = null;
      try { fatalReport = fs.readdirSync(logDir).filter((f) => /^report\..*\.json$/.test(f)).sort().pop() ?? null; } catch { /* no folder */ }
      const msg = `The previous run (pid ${last.pid}, started ${last.time}) ended without a shutdown line: it was killed, the PC lost power or went to sleep, or it crashed hard. Last sign of life: ${seen || 'unknown'}. Last memory: ${lastMemory ? JSON.stringify(lastMemory) : 'unknown'}.${fatalReport ? ` A fatal-error report exists: ${fatalReport}.` : ''}`;
      logger.warn(msg);
      write('previous-run-lost', { previousPid: last.pid, previousStarted: last.time, lastSeen: seen || null, lastMemory, fatalReport });
    }
  } catch { /* first start */ }

  write('boot', { node: process.version, ...memorySnapshot() });

  const heartbeat = setInterval(() => {
    try { fs.writeFileSync(beat, JSON.stringify({ time: new Date().toISOString(), pid, uptimeSeconds: Math.round((Date.now() - started) / 1000), memory: memorySnapshot() })); } catch { /* ignore */ }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    // Only logs: Nest's shutdown hooks (enableShutdownHooks in main.ts) do the actual closing and re-raise the signal.
    process.on(signal, () => {
      write('signal', { signal });
      logger.warn(`Received ${signal}: the backend is shutting down (uptime ${Math.round((Date.now() - started) / 1000)} s).`);
      setTimeout(() => {
        write('shutdown-forced', { signal, afterMs: SHUTDOWN_LIMIT_MS });
        process.exit(0);
      }, SHUTDOWN_LIMIT_MS).unref();
    });
  }

  process.on('uncaughtException', (err: Error, origin: string) => {
    write('crash', { origin, message: String(err?.message ?? err).slice(0, 500), stack: String(err?.stack ?? '').slice(0, 1500) });
    logger.error(`Uncaught ${origin}: ${err?.message ?? err}`, err?.stack);
    process.exit(1); // same as Node's default: an uncaught error ends the process
  });

  process.on('exit', (code) => {
    write('exit', { code });
    try { fs.rmSync(beat, { force: true }); } catch { /* ignore */ }
  });
}
