import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { AlertService, DigestStats, esc } from './alert.service';
import { card, explainError } from './alert-format';

const hhmm = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
import { runAsJob } from '../../common/logging/job-context';
import { AlertSettingsService } from './alert-settings.service';

interface AlertState {
    lastBackupId?: number;
    lastDigestDate?: string;
    noBackupAlertedOn?: string;
    licenceNotified?: string[];
    stats?: DigestStats;
}

/**
 * Background checks that raise alerts on their own: startup, database reachability, new
 * backups, licence expiry, "no backup for a day", and the morning digest.
 * Every check is wrapped so a failure here can never affect the application.
 */
@Injectable()
export class AlertsSchedulerService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(AlertsSchedulerService.name);
    private readonly timers: NodeJS.Timeout[] = [];
    private readonly statePath: string;
    private state: AlertState = {};
    private dbDownSince: Date | null = null;
    private dbFailures = 0;

    constructor(
        private readonly alerts: AlertService,
        private readonly ds: DataSource,
        private readonly config: ConfigService,
        private readonly settings: AlertSettingsService,
    ) {
        this.statePath = path.join(this.config.get('LOG_FILE_PATH', './logs'), '.alert-state.json');
    }

    async onApplicationBootstrap() {
        this.loadState();
        this.alerts.restore(this.state.stats);
        this.startupMessage();
        await this.safe(async () => {
            if (this.state.lastBackupId === undefined) {
                const r = await this.ds.query('SELECT COALESCE(MAX(id), 0) AS id FROM backup_log');
                this.state.lastBackupId = Number(r[0].id);
                this.saveState();
            }
        });
        this.every(60_000, () => this.pingDb());
        this.every(120_000, () => this.pollBackups());
        this.every(60 * 60_000, () => this.hourlyChecks(), 5 * 60_000);
        this.every(60_000, () => this.maybeSendDigest());
        this.every(60_000, async () => this.alerts.sweepPresence());
        this.every(60_000, async () => { this.state.stats = this.alerts.snapshot(); this.saveState(); });
    }

    onModuleDestroy() {
        this.timers.forEach(clearInterval);
        this.state.stats = this.alerts.snapshot();
        this.saveState();
    }

    // ───────────────────────── helpers ─────────────────────────

    private every(ms: number, fn: () => Promise<void>, firstAfterMs?: number) {
        const t = setInterval(() => void this.safe(fn), ms);
        t.unref();
        this.timers.push(t);
        if (firstAfterMs) setTimeout(() => void this.safe(fn), firstAfterMs).unref();
    }

    private async safe(fn: () => Promise<void>) {
        try { await runAsJob('alert-check', fn); } catch (e: any) { this.logger.warn(`Alert check failed: ${e.message}`); }
    }

    private loadState() {
        try { this.state = JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch { this.state = {}; }
    }

    private saveState() {
        try {
            fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
            fs.writeFileSync(this.statePath, JSON.stringify(this.state));
        } catch (e: any) { this.logger.warn(`Could not save alert state: ${e.message}`); }
    }

    private todayKey() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // ───────────────────────── checks ─────────────────────────

    private startupMessage() {
        let version = process.env.npm_package_version || '';
        try { version = version || JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version; } catch { /* optional */ }
        if (this.config.get('ALERT_STARTUP') === 'false' || !this.settings.isEnabled('system.started')) return;
        this.alerts.send('system.started', 'errors', `✅ <b>Backend started</b>${version ? `  ·  v${esc(version)}` : ''}`);
    }

    /** Two failed pings in a row = down; one alert on the way down, one on recovery. */
    /**
     * The ping uses its own short-lived connection, not the application's pool. A busy server (many heavy reports at once)
     * can use up every pooled connection, so a ping through the pool waits and "fails" while the database is perfectly
     * fine, which sent false "Database not reachable" alerts. A dedicated connection only fails when the database does.
     */
    private async pingDatabase(): Promise<void> {
        const o: any = this.ds.options;
        if (!o || o.type !== 'postgres' || !o.host) { await this.ds.query('SELECT 1'); return; }
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Client } = require('pg');
        const client = new Client({
            host: o.host, port: o.port, user: o.username, password: o.password, database: o.database,
            ssl: o.ssl, connectionTimeoutMillis: 8000, statement_timeout: 8000, query_timeout: 8000,
        });
        // A client that errors after connecting (server restart) must not crash the process.
        client.on('error', () => undefined);
        try {
            await client.connect();
            await client.query('SELECT 1');
        } finally {
            await client.end().catch(() => undefined);
        }
    }

    private async pingDb() {
        try {
            await this.pingDatabase();
            if (this.dbDownSince) {
                const mins = Math.max(1, Math.round((Date.now() - this.dbDownSince.getTime()) / 60000));
                if (this.settings.isEnabled('system.db')) this.alerts.send('system.db', 'errors', `✅ <b>Database reachable again</b>\nIt was down for about ${mins} min.`);
            }
            this.dbDownSince = null;
            this.dbFailures = 0;
        } catch (e: any) {
            this.dbFailures++;
            if (this.dbFailures === 2 && !this.dbDownSince) {
                this.dbDownSince = new Date();
                if (this.settings.isEnabled('system.db')) this.alerts.send('system.db', 'errors', card({
                    icon: '🚨', title: 'Database not reachable', context: hhmm(),
                    fields: [{ label: 'Error code', value: (e as any)?.code || (e as any)?.name, code: true }],
                    technical: String(e.message),
                    plain: explainError({ code: (e as any)?.code, message: String(e.message) }) + ' Until it is back, users will see errors on every screen.',
                }));
            }
        }
    }

    private async pollBackups() {
        const rows = await this.ds.query(
            'SELECT id, file_name, file_size, status, error_message, backup_type FROM backup_log WHERE id > $1 ORDER BY id',
            [this.state.lastBackupId ?? 0],
        );
        for (const r of rows) {
            const ok = String(r.status).toLowerCase() === 'success';
            if (ok && this.settings.isEnabled('backup.suspect')) {
                const prev = await this.ds.query("SELECT file_size FROM backup_log WHERE id < $1 AND lower(status) = 'success' ORDER BY id DESC LIMIT 1", [r.id]);
                const size = Number(r.file_size) || 0, before = Number(prev[0]?.file_size) || 0;
                if (size < 100 * 1024 || (before > 1024 * 1024 && size < before * 0.5)) this.alerts.backupSuspect({ fileName: r.file_name, sizeBytes: size, previousBytes: before || undefined });
            }
            this.alerts.backupResult({
                ok: String(r.status).toLowerCase() === 'success',
                fileName: r.file_name,
                sizeBytes: Number(r.file_size) || undefined,
                error: r.error_message || r.status,
                type: r.backup_type,
            });
            this.state.lastBackupId = Number(r.id);
        }
        if (rows.length) this.saveState();
    }

    private async hourlyChecks() {
        // No successful backup in 26 h (alert once per day).
        const b = await this.ds.query(
            "SELECT EXTRACT(EPOCH FROM (now() - MAX(created_at))) / 3600 AS hrs FROM backup_log WHERE lower(status) = 'success'");
        const hrs = b[0]?.hrs === null || b[0]?.hrs === undefined ? null : Number(b[0].hrs);
        const missingAfter = this.settings.param('backup.missing') || 26;
        if (this.settings.isEnabled('backup.missing') && hrs !== null && hrs > missingAfter && this.state.noBackupAlertedOn !== this.todayKey()) {
            this.alerts.noRecentBackup(Math.floor(hrs));
            this.state.noBackupAlertedOn = this.todayKey();
            this.saveState();
        }

        // Licence: notify once at 30, 7, 1 days and on expiry.
        const l = await this.ds.query(
            "SELECT expires_at FROM license_keys WHERE lower(status::text) = 'active' ORDER BY expires_at DESC LIMIT 1");
        if (l[0]?.expires_at && this.settings.isEnabled('licence.expiry')) {
            const exp = new Date(l[0].expires_at);
            const days = Math.ceil((exp.getTime() - Date.now()) / 86_400_000);
            const done = new Set(this.state.licenceNotified || []);
            const hit = [0, 1, 7, 30].find((t) => days <= t);
            const id = hit === undefined ? '' : `${exp.toISOString().slice(0, 10)}:${hit}`;
            if (hit !== undefined && !done.has(id)) {
                this.alerts.licenceExpiring(days, exp.toISOString().slice(0, 10));
                [0, 1, 7, 30].filter((t) => t >= hit).forEach((t) => done.add(`${exp.toISOString().slice(0, 10)}:${t}`));
                this.state.licenceNotified = [...done];
                this.saveState();
            }
        }
    }

    private async maybeSendDigest() {
        const hour = this.settings.param('digest.daily');
        const now = new Date();
        if (now.getHours() !== hour || this.state.lastDigestDate === this.todayKey() || !this.alerts.enabled || !this.settings.isEnabled('digest.daily')) return;
        this.state.lastDigestDate = this.todayKey();
        this.saveState();
        await this.sendDigest();
    }

    /** The Kova AI part of the digest (counts only, never question text). Empty when the AI was not used. */
    aiDigestLines(ai: { questions: number; answerMs: number[]; slowMins: number; autoOffs: number; turnedAway: number }, tools: Array<{ tool: string; n: string | number }>): string[] {
        if (!this.settings.isEnabled('digest.daily') || (!ai.questions && !ai.autoOffs && !ai.turnedAway && !ai.slowMins)) return [];
        const sorted = [...ai.answerMs].sort((a, b) => a - b);
        const secs = (ms: number) => (ms / 1000).toFixed(1);
        const lines = ['', '<b>AI assistant</b>', `🤖 ${ai.questions} questions${sorted.length ? ` · typical answer ${secs(sorted[Math.floor(sorted.length / 2)]!)} s, slowest ${secs(sorted[sorted.length - 1]!)} s` : ''}`];
        if (ai.slowMins || ai.autoOffs || ai.turnedAway) lines.push(`🐢 slowed down ${ai.slowMins} min · paused itself ${ai.autoOffs}× · ${ai.turnedAway} turned away`);
        if (tools.length) lines.push(`🛠 most used: ${tools.map((t) => `<code>${esc(t.tool)}</code> ×${t.n}`).join(', ')}`);
        return lines;
    }

    /**
     * Welcome tour part of the digest (same numbers as Settings > Welcome Tour > Tour insights).
     * Shows the last 24 hours plus the running total; left out when nobody touched the tour today.
     */
    private async tourDigestLines(q: (sql: string, p?: unknown[]) => Promise<any[]>): Promise<string[]> {
        const [day, total, users, skips] = await Promise.all([
            q(`SELECT count(DISTINCT user_id) FILTER (WHERE event = 'start') AS started,
                      count(DISTINCT user_id) FILTER (WHERE event = 'tour_done') AS finished,
                      count(DISTINCT user_id) FILTER (WHERE event = 'skip') AS skipped
                 FROM onboarding_events WHERE created_at > now() - interval '24 hours'`),
            q(`SELECT count(DISTINCT user_id) FILTER (WHERE event = 'start') AS started,
                      count(DISTINCT user_id) FILTER (WHERE event = 'tour_done') AS finished
                 FROM onboarding_events`),
            q(`SELECT count(*) AS c FROM usermaster WHERE enable_disable = 'E'`),
            q(`SELECT step, count(*) AS n FROM onboarding_events
                WHERE event = 'skip' AND step IS NOT NULL AND created_at > now() - interval '24 hours'
                GROUP BY step ORDER BY n DESC LIMIT 3`),
        ]);
        const d = day[0] || {};
        const started = Number(d.started || 0), finished = Number(d.finished || 0), skipped = Number(d.skipped || 0);
        if (!started && !finished && !skipped) return [];
        const allUsers = Number(users[0]?.c || 0), allStarted = Number(total[0]?.started || 0), allDone = Number(total[0]?.finished || 0);
        const pct = (n: number) => (allUsers > 0 ? Math.round((n / allUsers) * 100) : 0);
        const lines = [
            '', '<b>Welcome tour</b>',
            `🧭 ${started} started · ✅ ${finished} finished · ⏭ ${skipped} left early`,
            `📈 Overall: ${allStarted} of ${allUsers} users started (${pct(allStarted)}%), ${allDone} finished the tour`,
        ];
        if (skips.length) lines.push(`🚪 left at: ${skips.map((s: any) => `<code>${esc(String(s.step))}</code> ×${s.n}`).join(', ')}`);
        return lines;
    }

    /** Public so an admin trigger or a test can call it. */
    async sendDigest(): Promise<void> {
        const q = (sql: string, p: unknown[] = []) => this.ds.query(sql, p).catch(() => [] as any[]);
        const [support, dayEnd, backup, flags, aiTools, tourLines] = await Promise.all([
            q("SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours') AS raised, COUNT(*) FILTER (WHERE status IN ('RESOLVED','CLOSED') AND updated_at > now() - interval '24 hours') AS done, COUNT(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS')) AS open FROM support_queries"),
            q("SELECT status FROM day_end_processes ORDER BY id DESC LIMIT 1"),
            q("SELECT COUNT(*) FILTER (WHERE lower(status)='success') AS ok, COUNT(*) FILTER (WHERE lower(status)<>'success') AS bad FROM backup_log WHERE created_at > now() - interval '24 hours'"),
            q("SELECT COUNT(*) AS n FROM loan_payment_flags WHERE status = 'OPEN'"),
            q("SELECT tool, COUNT(*) AS n FROM kova_audit WHERE at > now() - interval '24 hours' GROUP BY tool ORDER BY n DESC LIMIT 3"),
            this.tourDigestLines(q).catch(() => [] as string[]),
        ]);
        const st = this.alerts.takeStats();
        const ai = this.alerts.takeAiStats();
        const n = (r: any[], k = 'n') => Number(r[0]?.[k] ?? 0);
        const busiest = st.hourly.indexOf(Math.max(...st.hourly));
        const topError = Object.entries(st.topErrors).sort((x, y) => y[1] - x[1])[0];
        const date = new Date().toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
        const lines = [
            `📊 <b>Daily digest</b>  ·  ${esc(date)}`,
            '',
            '<b>Support</b>',
            `🆕 ${n(support, 'raised')} raised · ✅ ${n(support, 'done')} resolved · 📌 ${n(support, 'open')} open`,
            '',
            '<b>Health</b> (since the last digest)',
            `🔴 ${st.errors} errors${topError ? ` (top: <code>${esc(topError[0])}</code> ×${topError[1]})` : ''}`,
            `🐢 ${st.slow} slow calls${st.slow ? ` (slowest ${(st.slowMax / 1000).toFixed(1)} s)` : ''}`,
            `💥 ${st.crashes} app errors reported`,
            '',
            '<b>Usage</b>',
            `👥 ${st.users.length} different users · ${st.logins} logins${st.failedLogins ? ` · ${st.failedLogins} failed` : ''}${st.peakOnline ? ` · peak ${st.peakOnline} online at once` : ''}${st.logins ? ` · busiest hour ${String(busiest).padStart(2, '0')}:00` : ''}`,
            '',
            '<b>Business</b>',
            `${dayEnd[0] ? (String(dayEnd[0].status).toLowerCase() === 'completed' ? '✅ Last day-end completed' : `⚠️ Last day-end: ${esc(dayEnd[0].status)}`) : '— No day-end yet'}`,
            `💾 Backups: ${n(backup, 'ok')} OK${n(backup, 'bad') ? `, ${n(backup, 'bad')} failed` : ''}`,
            `🚩 ${n(flags)} open EMI flags`,
            ...tourLines,
            ...this.aiDigestLines(ai, aiTools),
        ];
        this.alerts.send('digest.daily', 'digest', lines.join('\n'));
    }
}
