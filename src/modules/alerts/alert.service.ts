import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TelegramChannel, TelegramClientService } from './telegram-client.service';
import { AlertSettingsService } from './alert-settings.service';
import { DiscordClientService } from './discord-client.service';
import { AlertBridge } from './alert-bridge';
import { ClientInfo } from './client-info';

const FLUSH_INTERVAL_MS = 10 * 60 * 1000;
const SEND_SPACING_MS = 3200; // Telegram allows ~20 messages/minute per group
const MAX_QUEUE = 200;
const FAILED_LOGIN_WINDOW_MS = 10 * 60 * 1000;

import { card, esc, explainClient, explainError } from './alert-format';
export { esc };

/**
 * Desktop-app log lines that are not crashes: React/antd dev warnings, Vite hot-reload messages, browser resize
 * warnings, and failed API calls (the backend already raises its own alert for a 5xx; 4xx are user/rights errors).
 */
export const isClientNoise = (message: string): boolean =>
    /^\s*Warning:|Encountered two children with the same key|\[vite\]|\[HMR\]|ResizeObserver loop|deprecated/i.test(message) ||
    /^\s*API\s+[A-Z]+\s+\S+\s*→\s*\d{3}/.test(message);

const hhmm = (d = new Date()) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const duration = (ms: number): string => {
    const m = Math.max(0, Math.round(ms / 60000));
    return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
};

export interface DigestStats {
    logins: number;
    failedLogins: number;
    users: string[];
    errors: number;
    slow: number;
    slowMax: number;
    crashes: number;
    hourly: number[];
    topErrors: Record<string, number>;
    peakOnline: number;
}

interface Presence {
    userId: string;
    username: string;
    role?: string;
    host: string;
    ip: string;
    mac: string;
    version: string;
    since: Date;
    last: Date;
}

interface Agg {
    count: number;
    sentCount: number;
    max: number;
    first: Date;
    last: Date;
    users: Set<string>;
    meta: Record<string, string>;
}

/**
 * Builds the human-readable Telegram alerts. Nothing here ever throws or blocks the caller:
 * every public method is fire-and-forget, and repeated problems are grouped into one
 * message plus a periodic "×N more" summary so the group is never flooded.
 *
 * Privacy: messages carry usernames, screens, error types and counts only — never member
 * names, account numbers or amounts.
 */
@Injectable()
export class AlertService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AlertService.name);
    private readonly queue: { channel: TelegramChannel; text: string; tg: boolean; dc: boolean; tries?: number }[] = [];
    private draining = false;
    private flushTimer?: NodeJS.Timeout;

    private readonly errors = new Map<string, Agg>();
    private readonly slow = new Map<string, Agg>();
    private readonly crashes = new Map<string, Agg>();
    private readonly failedLogins = new Map<string, number[]>();
    private readonly sessions = new Map<string, Date>();
    /** Who is online: one entry per user per PC, kept alive by the app's heartbeat. */
    private readonly presence = new Map<string, Presence>();

    /** What the daily digest reports. Kept in memory (and saved by the scheduler) because the
     *  access-log table is not written to; reset after each digest. */
    private stats: DigestStats = AlertService.emptyStats();

    static emptyStats(): DigestStats {
        return { logins: 0, failedLogins: 0, users: [], errors: 0, slow: 0, slowMax: 0, crashes: 0, hourly: new Array(24).fill(0), topErrors: {}, peakOnline: 0 };
    }

    snapshot(): DigestStats { return JSON.parse(JSON.stringify(this.stats)); }

    restore(s?: DigestStats): void {
        if (s && Array.isArray(s.hourly) && s.hourly.length === 24) this.stats = { ...AlertService.emptyStats(), ...s };
    }

    constructor(
        private readonly config: ConfigService,
        private readonly telegram: TelegramClientService,
        private readonly settings: AlertSettingsService,
        private readonly discord: DiscordClientService,
    ) { }

    onModuleInit() {
        AlertBridge.set(this);
        this.flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
        this.flushTimer.unref();
    }

    onModuleDestroy() {
        if (this.flushTimer) clearInterval(this.flushTimer);
    }

    get enabled(): boolean {
        return this.config.get('ALERTS_ENABLED') !== 'false' && (this.telegram.isConfigured() || this.discord.anyConfigured());
    }

    /** Is this alert switched on in Settings (and the master switch on)? */
    private on(key: string): boolean {
        return this.settings.isEnabled(key);
    }

    /** Slow-call limit in ms, from Settings (falls back to the .env default). */
    slowThresholdMs(): number {
        return this.settings.param('error.slow') * 1000 || Number(this.config.get('SLOW_API_MS')) || 5000;
    }

    /** Sends one test message per channel to a destination, ignoring the alert switches, so Settings can prove the link works. */
    async sendTest(dest: 'telegram' | 'discord'): Promise<number> {
        const channels: [TelegramChannel, string][] = [['queries', 'Queries & Jira'], ['errors', 'Errors & Crashes'], ['activity', 'Activity'], ['business', 'Business events'], ['digest', 'Daily digest']];
        let sent = 0;
        for (const [channel, name] of channels) {
            const text = `${this.tag()}✅ <b>Test message</b> from Settings → Notifications\nThis is the <b>${esc(name)}</b> channel.`;
            try {
                if (dest === 'telegram') {
                    if (!this.telegram.isConfigured()) return 0;
                    await this.telegram.send(text, channel, 'HTML');
                } else {
                    if (!this.discord.isConfigured(channel)) continue;
                    await this.discord.send(text, channel);
                }
                sent++;
            } catch (e: any) { this.logger.warn(`Test message failed for ${name}: ${e.message}`); }
            await new Promise((r) => setTimeout(r, dest === 'telegram' ? SEND_SPACING_MS : 700));
        }
        return sent;
    }

    /** Non-production installs are tagged so test noise is never mistaken for the real thing. */
    private tag(): string {
        const env = this.config.get<string>('ALERT_ENV') || 'dev';
        return env === 'production' ? '' : `<code>[${esc(env)}]</code> `;
    }

    // ───────────────────────── sending ─────────────────────────

    /**
     * Queue one alert. `key` is the alert's catalogue key: the Settings switches decide whether it
     * goes out, and to Telegram, Discord or both. A destination that is not configured is skipped.
     */
    send(key: string, channel: TelegramChannel, html: string, only?: 'discord' | 'telegram'): void {
        if (this.config.get('ALERTS_ENABLED') === 'false') return;
        const d = this.settings.destinations(key);
        const tg = d.telegram && only !== 'discord' && this.telegram.isConfigured();
        const dc = d.discord && only !== 'telegram' && this.discord.isConfigured(channel);
        if (!tg && !dc) return;
        if (this.queue.length >= MAX_QUEUE) this.queue.shift(); // drop the oldest, never grow unbounded
        this.queue.push({ channel, text: `${this.tag()}${html}`, tg, dc });
        void this.drain();
    }

    private async drain(): Promise<void> {
        if (this.draining) return;
        this.draining = true;
        try {
            while (this.queue.length) {
                const item = this.queue.shift()!;
                if (item.tg) {
                    try {
                        await this.telegram.send(item.text, item.channel, 'HTML');
                    } catch (e: any) {
                        this.logger.warn(`Telegram alert not sent: ${e.message}`);
                        // A network drop (not a rejected message) is retried once more, later, so the alert is not lost.
                        if (/network error|Telegram 429|Telegram 5/.test(String(e.message)) && !item.tries) {
                            this.queue.push({ ...item, dc: false, tries: 1 }); // copy: Discord still sends this item below, once
                            item.tries = 1;
                        }
                    }
                }
                if (item.dc) {
                    try {
                        await this.discord.send(item.text, item.channel);
                    } catch (e: any) {
                        this.logger.warn(`Discord alert not sent: ${e.message}`);
                    }
                }
                // Telegram allows ~20 messages a minute per group; Discord needs far less spacing.
                if (this.queue.length) await new Promise((r) => setTimeout(r, item.tg ? SEND_SPACING_MS : 700));
            }
        } finally {
            this.draining = false;
        }
    }

    // ───────────────────────── errors / slow / crashes ─────────────────────────

    /** A 5xx (or unexpected) backend error. First occurrence is sent at once; repeats are summarised. */
    reportServerError(e: { method: string; route: string; status: number; message: string; user?: string; requestId?: string; code?: string; name?: string; at?: string }): void {
        this.stats.errors++;
        const topKey = `${e.method} ${e.route}`;
        this.stats.topErrors[topKey] = (this.stats.topErrors[topKey] || 0) + 1;
        if (!this.on('error.backend')) return;
        const message = e.message.replace(/\s+/g, ' ').slice(0, 300);
        const key = `${e.method} ${e.route} ${e.status} ${message.slice(0, 160).replace(/\d+/g, '#')}`;
        const meta = { method: e.method, route: e.route, status: String(e.status), code: e.code || '', name: e.name || '', message, at: e.at || '', requestId: e.requestId || '' };
        const agg = this.touch(this.errors, key, e.user, 0, meta);
        if (agg.count === 1) {
            agg.sentCount = 1;
            this.send('error.backend', 'errors', this.serverErrorCard(meta, e.user));
        }
    }

    /** One backend-error card: where, who, error code, technical text and a plain-English reading. */
    private serverErrorCard(m: Record<string, string>, user?: string, repeat?: { count: number; more: number; users: number; first: Date; last: Date }): string {
        const status = Number(m.status);
        return card({
            icon: '🔴',
            title: repeat ? `Backend error ×${repeat.count}` : 'Backend error',
            context: `HTTP ${m.status}`,
            fields: [
                { label: 'Where', value: `${m.method} ${m.route}`, code: true },
                { label: 'Error code', value: [m.code, m.name].filter(Boolean).join(' · ') || `HTTP ${m.status}`, code: true },
                { label: 'In code', value: m.at, code: true },
                repeat
                    ? { label: 'Repeats', value: `+${repeat.more} in the last 10 min · ${repeat.users || 'unknown'} user(s) · first ${hhmm(repeat.first)}, last ${hhmm(repeat.last)}` }
                    : { label: 'User', value: `${user || 'not signed in'}  ·  ${hhmm()}` },
                { label: 'Trace id', value: m.requestId, code: true },
            ],
            technical: m.message,
            plain: explainError({ status, code: m.code, name: m.name, message: m.message }),
            note: repeat ? undefined : 'Repeats of this same error are summarised every 10 minutes, not sent one by one.',
        });
    }

    reportSlowCall(e: { method: string; route: string; ms: number; user?: string }): void {
        this.stats.slow++;
        this.stats.slowMax = Math.max(this.stats.slowMax, e.ms);
        if (!this.on('error.slow')) return;
        const key = `${e.method} ${e.route}`;
        const agg = this.touch(this.slow, key, e.user, e.ms);
        if (agg.count === 1) {
            agg.sentCount = 1;
            this.send('error.slow', 'errors', card({
                icon: '🐢', title: 'Slow API call', context: `${(e.ms / 1000).toFixed(1)} s`,
                fields: [
                    { label: 'Where', value: `${e.method} ${e.route}`, code: true },
                    { label: 'Limit', value: `${(this.slowThresholdMs() / 1000).toFixed(0)} s (Settings → Notifications)` },
                    { label: 'User', value: e.user },
                ],
                plain: 'The server answered correctly, but slowly. Users on this screen felt a delay. Usually a heavy query or a busy database; repeats are summarised every 10 minutes.',
            }));
        }
    }

    /** A crash/error reported by the desktop app through the client-log endpoint. */
    reportClientCrash(e: { host: string; route: string; message: string; user?: string; version?: string }): void {
        if (isClientNoise(e.message)) return; // dev warnings and failed API calls are not app crashes
        this.stats.crashes++;
        if (!this.on('error.client')) return;
        const message = e.message.replace(/\s+/g, ' ').slice(0, 200);
        const key = `${e.route} ${message.replace(/\d+/g, '#')}`; // "(31ms)" vs "(47ms)" is the same problem
        const agg = this.touch(this.crashes, key, e.user, 0, { host: e.host, version: e.version || '', route: e.route, message });
        if (agg.count === 1) {
            agg.sentCount = 1;
            this.send('error.client', 'errors', this.clientCrashCard(e.route, e.host, e.version, message));
        }
    }

    private clientCrashCard(route: string, host: string, version: string | undefined, message: string, repeat?: { count: number; more: number; users: number }): string {
        return card({
            icon: '💥',
            title: repeat ? `App error ×${repeat.count}` : 'App error',
            context: route || 'unknown screen',
            fields: [
                { label: 'Screen', value: route || 'unknown screen', code: true },
                { label: 'PC', value: `${host || 'unknown PC'}${version ? `  ·  app v${version}` : ''}` },
                repeat ? { label: 'Repeats', value: `+${repeat.more} in the last 10 min · ${repeat.users || 'unknown'} user(s)` } : { label: 'Time', value: hhmm() },
            ],
            technical: message,
            plain: explainClient(message),
        });
    }

    private touch(map: Map<string, Agg>, key: string, user: string | undefined, max: number, meta: Record<string, string> = {}): Agg {
        const now = new Date();
        let a = map.get(key);
        if (!a) {
            a = { count: 0, sentCount: 0, max: 0, first: now, last: now, users: new Set(), meta };
            map.set(key, a);
        }
        a.count++;
        a.last = now;
        a.max = Math.max(a.max, max);
        if (user) a.users.add(user);
        return a;
    }

    /** Every 10 minutes: one "×N more" summary per repeating problem, then forget idle ones. */
    private flush(): void {
        const now = Date.now();
        const sweep = (map: Map<string, Agg>, label: (k: string, a: Agg, more: number) => string, channel: TelegramChannel, alertKey: string) => {
            for (const [key, a] of map) {
                const more = a.count - a.sentCount;
                if (more > 0) {
                    a.sentCount = a.count;
                    if (this.on(alertKey)) this.send(alertKey, channel, label(key, a, more));
                } else if (now - a.last.getTime() > 60 * 60 * 1000) {
                    map.delete(key);
                }
            }
        };
        sweep(this.errors, (_k, a, more) =>
            this.serverErrorCard(a.meta, undefined, { count: a.count, more, users: a.users.size, first: a.first, last: a.last }), 'errors', 'error.backend');
        sweep(this.slow, (k, a, more) => card({
            icon: '🐢', title: `Slow API call ×${a.count}`, context: `slowest ${(a.max / 1000).toFixed(1)} s`,
            fields: [{ label: 'Where', value: k, code: true }, { label: 'Repeats', value: `+${more} in the last 10 min` }],
        }), 'errors', 'error.slow');
        sweep(this.crashes, (_k, a, more) =>
            this.clientCrashCard(a.meta.route, a.meta.host, a.meta.version, a.meta.message, { count: a.count, more, users: a.users.size }), 'errors', 'error.client');
    }

    // ───────────────────────── login / logout ─────────────────────────

    private where(c: ClientInfo): string {
        const parts = [c.host && `🖥 ${esc(c.host)}`, c.ip && esc(c.ip)].filter(Boolean);
        return parts.length ? parts.join(' · ') : '🖥 unknown PC';
    }

    private extra(c: ClientInfo): string {
        const parts = [c.mac && `🔌 MAC ${esc(c.mac)}`, c.version && `v${esc(c.version)}`, hhmm()].filter(Boolean);
        return parts.join(' · ');
    }

    loginOk(e: { userId: string | number; username: string; role?: string; client: ClientInfo }): void {
        this.failedLogins.delete(`${e.username.toLowerCase()}|${e.client.ip}`);
        this.stats.logins++;
        this.stats.hourly[new Date().getHours()]++;
        if (!this.stats.users.includes(e.username)) this.stats.users.push(e.username);
        this.sessions.set(String(e.userId), new Date());
        this.touchPresence(e);
        if (!this.on('login.success')) return;
        this.send('login.success', 'activity',
            `🟢 <b>${esc(e.username)}</b> logged in${e.role ? ` <i>(${esc(String(e.role).toLowerCase())})</i>` : ''}\n${this.where(e.client)}\n${this.extra(e.client)}`);
    }

    logout(e: { userId: string | number; username: string; client: ClientInfo }): void {
        const since = this.sessions.get(String(e.userId));
        this.sessions.delete(String(e.userId));
        this.dropPresence(e.userId, e.client);
        if (!this.on('logout')) return;
        this.send('logout', 'activity',
            `⚪ <b>${esc(e.username)}</b> logged out\n${this.where(e.client)}\n${since ? `⏱ session ${duration(Date.now() - since.getTime())} · ` : ''}${this.extra(e.client)}`);
    }

    /** Alerts on the 3rd failure within 10 minutes (then at 10, 25, 50…) so a typo does not ping you. */
    loginFailed(e: { username: string; client: ClientInfo }): void {
        this.stats.failedLogins++;
        const key = `${e.username.toLowerCase()}|${e.client.ip}`;
        const now = Date.now();
        const hits = (this.failedLogins.get(key) || []).filter((t) => now - t < FAILED_LOGIN_WINDOW_MS);
        hits.push(now);
        this.failedLogins.set(key, hits);
        // First alert at the threshold from Settings, then every 10 more attempts.
        const limit = this.settings.param('login.failed') || 3;
        const fire = hits.length === limit || (hits.length > limit && (hits.length - limit) % 10 === 0);
        if (fire && this.on('login.failed')) {
            this.send('login.failed', 'activity',
                `🔐 <b>${hits.length} failed logins</b> for <code>${esc(e.username || '(blank)')}</code> in 10 min\n${this.where(e.client)}\n${this.extra(e.client)}\nThe account is not locked.`);
        }
    }

    // ───────────────────────── presence (who is online) ─────────────────────────

    private touchPresence(e: { userId: string | number; username: string; role?: string; client: ClientInfo }): void {
        const key = `${e.userId}|${e.client.host || e.client.ip || 'unknown'}`;
        const now = new Date();
        const cur = this.presence.get(key);
        if (cur) {
            cur.last = now;
            cur.ip = e.client.ip || cur.ip;
            cur.mac = e.client.mac || cur.mac;
            cur.version = e.client.version || cur.version;
            if (e.role) cur.role = e.role;
        } else {
            this.presence.set(key, {
                userId: String(e.userId), username: e.username, role: e.role,
                host: e.client.host, ip: e.client.ip, mac: e.client.mac, version: e.client.version,
                since: this.sessions.get(String(e.userId)) ?? now, last: now,
            });
        }
        this.stats.peakOnline = Math.max(this.stats.peakOnline || 0, this.presence.size);
    }

    /** Called by the app every minute while a user is signed in. */
    heartbeat(e: { userId: string | number; username: string; role?: string; client: ClientInfo }): void {
        this.touchPresence(e);
    }

    /** A clean logout: remove that PC (or every PC of the user when the PC is unknown). */
    private dropPresence(userId: string | number, client: ClientInfo): void {
        for (const [key, p] of this.presence) {
            if (p.userId !== String(userId)) continue;
            if (!client.host || p.host === client.host) this.presence.delete(key);
        }
    }

    /** An administrator ended this user's sessions (Logout User): they are offline now, not at the next sweep. */
    forgetPresence(userId: string | number): void {
        for (const [key, p] of this.presence) if (p.userId === String(userId)) this.presence.delete(key);
        this.sessions.delete(String(userId));
    }

    /** Everyone currently online, longest-connected first. */
    onlineNow() {
        const now = Date.now();
        return [...this.presence.values()]
            .sort((a, b) => a.since.getTime() - b.since.getTime())
            .map((p) => ({
                username: p.username, role: p.role || '', host: p.host, ip: p.ip, mac: p.mac, version: p.version,
                since: p.since.toISOString(), lastSeen: p.last.toISOString(),
                minutes: Math.max(0, Math.round((now - p.since.getTime()) / 60000)),
            }));
    }

    /** Ids of the users that have signalled recently (used by Logout User's active-sessions list, ES-114). */
    onlineUserIds(): Set<string> {
        return new Set([...this.presence.values()].map((p) => p.userId));
    }

    /** Every minute (scheduler): anyone silent for longer than the Settings limit has gone offline. */
    sweepPresence(): void {
        const minutes = this.settings.param('presence.offline') || 3;
        const now = Date.now();
        for (const [key, p] of this.presence) {
            if (now - p.last.getTime() <= minutes * 60_000) continue;
            this.presence.delete(key);
            if (![...this.presence.values()].some((x) => x.userId === p.userId)) this.sessions.delete(p.userId);
            if (!this.on('presence.offline')) continue;
            const where = this.where({ ip: p.ip, host: p.host, mac: p.mac, version: p.version });
            this.send('presence.offline', 'activity',
                `⚪ <b>${esc(p.username)}</b> went offline (no signal for ${minutes} min)\n${where}\n⏱ was online ${duration(p.last.getTime() - p.since.getTime())} · ${hhmm()}`);
        }
    }

    /** The "Post to channels" button in Settings. Returns how many people are online. */
    sendOnlineSnapshot(): number {
        const list = this.onlineNow();
        const lines = list.length
            ? list.map((u) => `• <b>${esc(u.username)}</b> — ${duration(u.minutes * 60_000)}${u.host ? ` · ${esc(u.host)}` : ''}`)
            : ['Nobody is signed in right now.'];
        this.send('presence.online', 'activity', `👥 <b>Online now (${list.length})</b>  ·  ${hhmm()}\n${lines.join('\n')}`);
        return list.length;
    }

    // ───────────────────────── admin changes ─────────────────────────

    private by(by: string): string {
        return `by <b>${esc(by || 'unknown')}</b> · ${hhmm()}`;
    }

    userCreated(e: { by: string; username: string; role?: string }): void {
        if (!this.on('admin.user')) return;
        this.send('admin.user', 'activity', `🛠 <b>User created</b>\n👤 <b>${esc(e.username)}</b>${e.role ? ` <i>(${esc(String(e.role).toLowerCase())})</i>` : ''}\n${this.by(e.by)}`);
    }

    userChanged(e: { by: string; username: string; changes: string[] }): void {
        if (!this.on('admin.user') || e.changes.length === 0) return;
        this.send('admin.user', 'activity', `🛠 <b>User changed</b>\n👤 <b>${esc(e.username)}</b>: ${esc(e.changes.join(', '))}\n${this.by(e.by)}`);
    }

    userDeleted(e: { by: string; username: string }): void {
        if (!this.on('admin.user')) return;
        this.send('admin.user', 'activity', `🗑 <b>User deleted</b>\n👤 <b>${esc(e.username)}</b>\n${this.by(e.by)}`);
    }

    rightsChanged(e: { by: string; level: string; added: number; removed: number; total: number }): void {
        if (!this.on('admin.rights')) return;
        this.send('admin.rights', 'activity', `🛡 <b>Rights changed</b> for level <b>${esc(e.level)}</b>\n+${e.added} added · −${e.removed} removed · ${e.total} menu items now allowed\n${this.by(e.by)}`);
    }

    passwordChanged(e: { by: string; username: string; self: boolean }): void {
        if (!this.on('admin.password')) return;
        this.send('admin.password', 'activity', e.self
            ? `🔑 <b>Password changed</b>\n👤 <b>${esc(e.username)}</b> changed their own password\n⏱ ${hhmm()}`
            : `🔑 <b>Password reset</b>\n👤 <b>${esc(e.username)}</b>'s password was reset\n${this.by(e.by)}`);
    }

    // ───────────────────────── business events ─────────────────────────

    easterEggsCompleted(e: { username: string }): void {
        if (!this.on('easter.complete')) return;
        this.send('easter.complete', 'activity', `🥚✨ <b>${esc(e.username)}</b> found every hidden Easter egg in the app. The hunt is complete!`);
    }

    dayEndDone(e: { date: string; seconds: number }): void {
        if (!this.on('dayend.done')) return;
        this.send('dayend.done', 'business', `✅ <b>Day-end completed</b>  ·  ${esc(e.date)}\n⏱ ${e.seconds} s`);
    }

    dayEndFailed(e: { date: string; error: string }): void {
        if (!this.on('dayend.failed')) return;
        this.send('dayend.failed', 'business', card({
            icon: '❌', title: 'Day-end failed', context: e.date,
            fields: [{ label: 'Time', value: hhmm() }],
            technical: e.error,
            plain: 'The day-end process stopped part-way. Everything it had done was rolled back, so no day was closed and no balance changed. It is safe to fix the cause and run day-end again.',
        }));
    }

    backupResult(e: { ok: boolean; fileName?: string; sizeBytes?: number; error?: string; type?: string }): void {
        if (!this.on(e.ok ? 'backup.ok' : 'backup.failed')) return;
        if (e.ok) {
            const mb = e.sizeBytes ? `📦 ${Math.round(e.sizeBytes / 1024 / 1024)} MB` : '';
            this.send('backup.ok', 'business', card({
                icon: '💾', title: 'Backup completed', context: hhmm(),
                fields: [{ label: 'Size', value: e.sizeBytes ? `${Math.round(e.sizeBytes / 1024 / 1024)} MB` : '' }, { label: 'Type', value: e.type }, { label: 'File', value: e.fileName, code: true }],
            }));
        } else {
            this.send('backup.failed', 'business', card({
                icon: '🚨', title: 'Backup failed', context: hhmm(),
                fields: [{ label: 'Type', value: e.type }, { label: 'File', value: e.fileName, code: true }],
                technical: (e.error || 'unknown error').slice(0, 300),
                plain: /ENOSPC|no space/i.test(e.error || '')
                    ? 'The disk is full, so the backup could not be written. Free some space and run the backup again.'
                    : /password|authentication|28P01/i.test(e.error || '')
                        ? 'The backup tool could not log in to the database. The database password in the server settings is wrong.'
                        : /pg_dump|ENOENT|not found/i.test(e.error || '')
                            ? 'The backup tool (pg_dump) could not be found or started on this server.'
                            : 'The database backup did not finish. Until one succeeds, the newest safe copy is the previous backup. Check Utility → Database BackUp.',
            }));
        }
    }

    noRecentBackup(hours: number): void {
        if (!this.on('backup.missing')) return;
        this.send('backup.missing', 'business', card({
            icon: '🚨', title: 'No recent backup', context: `${hours} h`,
            plain: `The last successful database backup is more than ${hours} hours old. If the server disk fails now, work since then would be lost. Check Utility → Database BackUp and run a backup.`,
        }));
    }

    licenceExpiring(days: number, until: string): void {
        if (!this.on('licence.expiry')) return;
        this.send('licence.expiry', 'business',
            `⏳ <b>Licence ${days <= 0 ? 'has expired' : `expires in ${days} day${days === 1 ? '' : 's'}`}</b>\nValid until ${esc(until)}.${days <= 0 ? ' The grace period applies.' : ' Renew to avoid the grace period.'}`);
    }

    /** Returns what the digest counters held and starts a fresh day. */
    takeStats(): DigestStats {
        const s = this.stats;
        this.stats = AlertService.emptyStats();
        return s;
    }
}
