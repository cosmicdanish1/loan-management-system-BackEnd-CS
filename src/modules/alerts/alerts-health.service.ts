import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as v8 from 'v8';
import { AlertService } from './alert.service';
import { AlertSettingsService } from './alert-settings.service';
import { runAsJob } from '../../common/logging/job-context';
import { BACKEND_VERSION } from '../../app.service';

interface HealthState {
    running?: boolean;
    lastAlive?: string;
    knownPcs?: Record<string, string[]>;
    lastUpdateNotified?: string;
    lastLedgerCheck?: string;
    ledgerSignature?: string;
    lastDayEndAlert?: string;
}

const SUSTAINED_SAMPLES = 10; // one sample a minute = 10 minutes

/**
 * Background watchers for the server itself: restarts, disk, memory, CPU, database connections, slow queries,
 * the result of a System Update, a day that was never closed, and a daily ledger check.
 * Every check is wrapped so a failure here can never affect the application, and each one alerts at most
 * once per problem (not once per minute).
 */
@Injectable()
export class AlertsHealthService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(AlertsHealthService.name);
    private readonly timers: NodeJS.Timeout[] = [];
    private readonly statePath: string;
    private readonly installDir = process.env.FIBE_INSTALL_DIR || process.cwd();
    private state: HealthState = {};
    private lastCpu = process.cpuUsage();
    private lastCpuAt = Date.now();
    private memStreak = { backend: 0, server: 0 };
    private cpuStreak = 0;

    constructor(
        private readonly alerts: AlertService,
        private readonly ds: DataSource,
        private readonly config: ConfigService,
        private readonly settings: AlertSettingsService,
    ) {
        this.statePath = path.join(this.config.get('LOG_FILE_PATH', './logs'), '.alert-health-state.json');
    }

    async onApplicationBootstrap() {
        this.loadState();
        this.alerts.importKnownPcs(this.state.knownPcs);
        this.checkPreviousRun();
        this.checkUpdateResult();
        this.markRunning();
        this.every(60_000, async () => this.minuteTick());
        this.every(15 * 60_000, async () => this.checkDisk(), 60_000);
        this.every(60_000, () => this.checkDatabase());
        this.every(60 * 60_000, () => this.hourlyChecks(), 3 * 60_000);
        this.every(10 * 60_000, () => this.maybeLedgerCheck(), 2 * 60_000);
    }

    onModuleDestroy() {
        this.timers.forEach(clearInterval);
        this.markClean();
    }

    // ───────────────────────── helpers ─────────────────────────

    private every(ms: number, fn: () => Promise<void>, firstAfterMs?: number) {
        const t = setInterval(() => void this.safe(fn), ms);
        t.unref();
        this.timers.push(t);
        if (firstAfterMs) setTimeout(() => void this.safe(fn), firstAfterMs).unref();
    }

    private async safe(fn: () => Promise<void>) {
        try { await runAsJob('alert-health', fn); } catch (e: any) { this.logger.warn(`Health check failed: ${e.message}`); }
    }

    private loadState() {
        try { this.state = JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch { this.state = {}; }
    }

    private saveState() {
        try {
            fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
            fs.writeFileSync(this.statePath, JSON.stringify(this.state));
        } catch (e: any) { this.logger.warn(`Could not save health state: ${e.message}`); }
    }

    // ───────────────────────── restart detection ─────────────────────────

    /** The last run left "running" behind: it never recorded a shutdown. A System Update restart is expected, not a crash. */
    private checkPreviousRun() {
        if (!this.state.running) return;
        const upd = this.readUpdateStatus();
        const lastAlive = this.state.lastAlive ? Date.parse(this.state.lastAlive) : 0;
        const updatedJustNow = !!upd?.startedAt && Date.parse(upd.startedAt) >= lastAlive - 5 * 60_000;
        if (updatedJustNow) return;
        this.alerts.restartedUnexpectedly({
            lastAlive: this.state.lastAlive ? new Date(this.state.lastAlive).toLocaleString('en-GB') : undefined,
            version: BACKEND_VERSION !== 'unknown' ? BACKEND_VERSION : undefined,
        });
    }

    /** Record "running", and record a clean stop when the process is told to end (Ctrl+C, service stop). */
    private markRunning() {
        this.state.running = true;
        this.state.lastAlive = new Date().toISOString();
        this.saveState();
        // ES-1255: in the server, Nest's shutdown hooks close the app and then end the process; killing it here cut that off.
        // Only a script that loads the app without those hooks (nobody else listens) still has to be ended here.
        for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as NodeJS.Signals[]) {
            try {
                process.once(sig, () => {
                    this.markClean();
                    if (process.listenerCount(sig) > 0) return;
                    try { process.kill(process.pid, sig); } catch { process.exit(0); }
                });
            } catch { /* signal not supported on this platform */ }
        }
        process.once('exit', () => this.markClean());
    }

    private markClean() {
        this.state.running = false;
        this.state.lastAlive = new Date().toISOString();
        this.state.knownPcs = this.alerts.exportKnownPcs();
        this.saveState();
    }

    // ───────────────────────── every minute: alive, memory, CPU ─────────────────────────

    private minuteTick() {
        this.state.lastAlive = new Date().toISOString();
        this.state.knownPcs = this.alerts.exportKnownPcs();
        this.saveState();

        // Memory: the backend's own heap against Node's limit, and the whole PC.
        const heap = v8.getHeapStatistics();
        const heapPct = (heap.used_heap_size / heap.heap_size_limit) * 100;
        const limit = this.settings.param('health.memory') || 85;
        this.memStreak.backend = heapPct >= limit ? this.memStreak.backend + 1 : 0;
        if (this.memStreak.backend === SUSTAINED_SAMPLES) {
            this.alerts.memoryHigh({ what: 'backend', pct: heapPct, usedMb: heap.used_heap_size / 1048576, limitMb: heap.heap_size_limit / 1048576 });
        }
        const total = os.totalmem();
        const usedPct = ((total - os.freemem()) / total) * 100;
        this.memStreak.server = usedPct >= Math.max(limit, 90) ? this.memStreak.server + 1 : 0;
        if (this.memStreak.server === SUSTAINED_SAMPLES) {
            this.alerts.memoryHigh({ what: 'server', pct: usedPct, usedMb: (total - os.freemem()) / 1048576, limitMb: total / 1048576 });
        }

        // CPU: microseconds of CPU used by this process over the minute, as a share of one core.
        const now = Date.now();
        const used = process.cpuUsage(this.lastCpu);
        const cpuPct = ((used.user + used.system) / 1000 / Math.max(1, now - this.lastCpuAt)) * 100;
        this.lastCpu = process.cpuUsage();
        this.lastCpuAt = now;
        const cpuLimit = this.settings.param('health.cpu') || 85;
        this.cpuStreak = cpuPct >= cpuLimit ? this.cpuStreak + 1 : 0;
        if (this.cpuStreak === SUSTAINED_SAMPLES) this.alerts.cpuHigh({ pct: cpuPct });
    }

    // ───────────────────────── disk space ─────────────────────────

    private checkDisk() {
        const below = this.settings.param('health.disk') || 15;
        const places: [string, string][] = [
            [this.config.get('LOG_FILE_PATH', './logs'), 'logs'],
            [path.join(this.installDir, 'backups'), 'backups'],
            [this.installDir, 'the backend and its data'],
        ];
        const seen = new Map<string, string[]>();
        const stats = new Map<string, { free: number; total: number }>();
        for (const [p, what] of places) {
            try {
                const abs = path.resolve(p);
                const root = path.parse(abs).root || abs;
                const s = fs.statfsSync(fs.existsSync(abs) ? abs : root);
                stats.set(root, { free: s.bavail * s.bsize, total: s.blocks * s.bsize });
                seen.set(root, [...(seen.get(root) || []), what]);
            } catch { /* drive not readable */ }
        }
        for (const [root, s] of stats) {
            if (!s.total) continue;
            const freePct = (s.free / s.total) * 100;
            // A large drive can have less than 15% free while still having plenty of room;
            // a small drive can be dangerous with 10 GB left even when its percentage looks safe.
            if (freePct < below || s.free < 10 * 1024 ** 3) {
                this.alerts.diskLow({ drive: root, freePct, freeGb: s.free / 1024 ** 3, totalGb: s.total / 1024 ** 3, what: (seen.get(root) || []).join(', ') });
            }
        }
    }

    // ───────────────────────── database: connections and slow queries ─────────────────────────

    private async checkDatabase() {
        const conn = await this.ds.query(
            "SELECT count(*)::int AS used, current_setting('max_connections')::int AS max FROM pg_stat_activity");
        const used = Number(conn[0]?.used), max = Number(conn[0]?.max);
        const limit = this.settings.param('health.dbconn') || 80;
        if (max > 0 && (used / max) * 100 >= limit) this.alerts.dbConnectionsHigh({ used, max });

        const seconds = this.settings.param('health.slowquery') || 10;
        const rows = await this.ds.query(
            `SELECT state, extract(epoch FROM (now() - query_start)) AS secs, query
               FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
                AND application_name NOT ILIKE 'pg_%' AND query !~* '^\\s*(COPY|VACUUM|CREATE\\s+(UNIQUE\\s+)?INDEX|REINDEX|ANALYZE|ALTER)'
                AND now() - query_start > make_interval(secs => $1)
              ORDER BY query_start LIMIT 3`, [seconds]);
        for (const r of rows) {
            const q = String(r.query || '');
            // Only the kind of statement and the table: never the values.
            const verb = (q.trim().split(/\s+/)[0] || 'QUERY').toUpperCase().slice(0, 12);
            const table = (q.match(/\b(?:from|into|update|join)\s+"?([a-z_][a-z0-9_.]*)"?/i) || [])[1] || '';
            this.alerts.slowQuery({ seconds: Number(r.secs), verb, table, state: String(r.state) });
        }
    }

    // ───────────────────────── System Update result ─────────────────────────

    private readUpdateStatus(): any | null {
        try { return JSON.parse(fs.readFileSync(path.join(this.installDir, 'update-status.json'), 'utf8')); } catch { return null; }
    }

    private checkUpdateResult() {
        const s = this.readUpdateStatus();
        if (!s || !s.finishedAt || s.state === 'running') return;
        const id = `${s.state}|${s.finishedAt}`;
        if (this.state.lastUpdateNotified === id) return;
        this.state.lastUpdateNotified = id;
        this.saveState();
        // An update finished a long time ago is history, not news (first run of this check on an old install).
        if (Date.now() - Date.parse(s.finishedAt) > 24 * 3600_000) return;
        this.alerts.updateResult({ state: s.state, from: s.from, to: s.to, error: s.error ? String(s.error).slice(0, 300) : undefined, by: s.requestedBy || undefined });
    }

    // ───────────────────────── business checks ─────────────────────────

    private todayKey() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    private async hourlyChecks() {
        // Day-end overdue: the open working date is older than today by the limit from Settings (one alert per day).
        if (!this.settings.isEnabled('dayend.overdue') || this.state.lastDayEndAlert === this.todayKey()) return;
        const rows = await this.ds.query('SELECT working_date FROM getworkingdate ORDER BY working_date DESC LIMIT 1');
        if (!rows[0]?.working_date) return;
        const wd = new Date(rows[0].working_date);
        const a = new Date(wd.getFullYear(), wd.getMonth(), wd.getDate()).getTime();
        const n = new Date(); const b = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
        const behind = Math.round((b - a) / 86_400_000);
        if (behind >= (this.settings.param('dayend.overdue') || 2)) {
            this.state.lastDayEndAlert = this.todayKey();
            this.saveState();
            this.alerts.dayEndOverdue({ workingDate: wd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }), daysBehind: behind });
        }
    }

    /** Once a day at the hour from Settings: every voucher of the last 2 days must have debit = credit; savings never negative. */
    private async maybeLedgerCheck() {
        const hour = this.settings.param('ledger.mismatch');
        if (new Date().getHours() !== hour || this.state.lastLedgerCheck === this.todayKey() || !this.settings.isEnabled('ledger.mismatch')) return;
        this.state.lastLedgerCheck = this.todayKey();
        this.saveState();
        const rows = await this.ds.query(`
            SELECT vchr_type, receipt_vchr_no, date_trunc('day', trans_date) AS dt,
                   sum(CASE WHEN trans_type = 'DR' THEN trans_amt ELSE 0 END) AS dr,
                   sum(CASE WHEN trans_type = 'CR' THEN trans_amt ELSE 0 END) AS cr
              FROM ledger
             WHERE trans_date >= now() - interval '2 days' AND receipt_vchr_no IS NOT NULL
             GROUP BY 1, 2, 3`);
        const bad = rows.filter((r: any) => Math.abs(Number(r.dr) - Number(r.cr)) > 0.005);
        const neg = await this.ds.query('SELECT count(*)::int AS n FROM sbmaster WHERE balance < 0');
        const negativeSb = Number(neg[0]?.n || 0);
        const samples = bad.slice(0, 5).map((r: any) => `${r.vchr_type || '?'}-${r.receipt_vchr_no}`);
        const signature = `${bad.map((r: any) => `${r.vchr_type}-${r.receipt_vchr_no}`).sort().join(',')}|${negativeSb}`;
        if (bad.length === 0 && negativeSb === 0) { this.state.ledgerSignature = ''; this.saveState(); return; }
        if (this.state.ledgerSignature === signature) return; // the same problem as yesterday: already told
        this.state.ledgerSignature = signature;
        this.saveState();
        this.alerts.ledgerMismatch({ unbalanced: bad.length, vouchers: rows.length, samples, negativeSb, signature });
    }
}
