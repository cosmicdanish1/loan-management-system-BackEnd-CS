import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, MoreThan, Repository, IsNull, Not } from 'typeorm';
import { CreateGuestSupportQueryDto } from '../dto/create-guest-support-query.dto';
import { SupportQuery, SupportStatus } from '../entities/support-query.entity';
import { SupportQueryStatusHistory } from '../entities/support-query-status-history.entity';
import { CreateSupportQueryDto } from '../dto/create-support-query.dto';
import { JiraClientService, queryLabel, toJiraLabel } from './jira-client.service';
import { TelegramClientService } from '../../alerts/telegram-client.service';
import { AlertSettingsService, JIRA_CREATE } from '../../alerts/alert-settings.service';
import { AlertService, esc } from '../../alerts/alert.service';
import { runAsJob } from '../../../common/logging/job-context';

const TYPE_LABEL: Record<string, string> = {
    BUG: 'Bug',
    QUESTION: 'Question',
    DATA_CORRECTION: 'Data correction',
    DB_DELETE: 'Database delete request',
    DB_UPDATE: 'Database update request',
    FEATURE_REQUEST: 'Feature request',
    OTHER: 'Other',
};

export const SUPPORT_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];

/** Most guest (before-login) requests accepted in one hour, whoever sends them. */
export const GUEST_HOURLY_CAP = 40;

const GUEST_SITUATION_LABEL: Record<string, string> = {
    CANNOT_LOGIN: 'cannot sign in',
    FORGOT_PASSWORD: 'forgot password',
    LICENSE: 'license problem',
    SERVER_UNREACHABLE: 'server not reachable',
    APP_WILL_NOT_OPEN: 'app will not open',
    OTHER: 'other',
};

const MAX_ATTEMPTS = 5;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;

/** Jira is asked about open tickets three times a day, inside office hours (server local time). */
export const STATUS_CHECK_HOURS = [9, 13, 18];
const STATUS_LAST_HOUR = 18; // nothing after 18:59
const STATUS_TICK_MS = 5 * 60 * 1000;

/** Jira status (name + category) to the four words the window shows. */
export function mapJiraStatus(name: string, category: string): SupportStatus {
    if (category === 'done') return /clos|cancel|reject|won.?t|declin|duplicate/i.test(name) ? 'CLOSED' : 'RESOLVED';
    if (category === 'indeterminate') return 'IN_PROGRESS';
    return 'OPEN';
}

/** The check slot that is due now, or null: a slot is due once its time has come and nothing was checked since it. */
export function dueStatusSlot(now: Date, lastCheckedAt: Date | null): Date | null {
    if (now.getHours() > STATUS_LAST_HOUR) return null;
    let due: Date | null = null;
    for (const h of STATUS_CHECK_HOURS) {
        const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
        if (slot.getTime() <= now.getTime()) due = slot;
    }
    if (!due) return null;
    return !lastCheckedAt || lastCheckedAt.getTime() < due.getTime() ? due : null;
}

export interface Reporter {
    userId: string | null;
    username: string | null;
    role: string | null;
    isAdmin: boolean;
}

@Injectable()
export class SupportQueryService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(SupportQueryService.name);
    private readonly inFlight = new Set<number>();
    /** Queries already announced on Discord (Telegram has its own retry/status columns). */
    private readonly discordNotified = new Set<number>();
    private timer?: NodeJS.Timeout;
    private statusTimer?: NodeJS.Timeout;
    private statusRunning = false;
    /** Slots that found no open ticket, so the quiet slot is not asked about again every few minutes. */
    private readonly emptySlots = new Set<number>();

    constructor(
        @InjectRepository(SupportQuery) private readonly repo: Repository<SupportQuery>,
        private readonly jira: JiraClientService,
        private readonly telegram: TelegramClientService,
        private readonly alertSettings: AlertSettingsService,
        private readonly alerts: AlertService,
        @InjectRepository(SupportQueryStatusHistory) private readonly history?: Repository<SupportQueryStatusHistory>,
    ) { }

    async onModuleInit() {
        await this.addPhoneReportColumns();
        // Re-deliver anything that was saved while Jira/Telegram were down or not configured yet.
        this.timer = setInterval(() => runAsJob('support-retry', () => this.retryPending()).catch((e) => this.logger.error(e.message)), RETRY_INTERVAL_MS);
        this.timer.unref();
        this.statusTimer = setInterval(() => runAsJob('support-status', () => this.checkStatuses()).catch((e) => this.logger.error(e.message)), STATUS_TICK_MS);
        this.statusTimer.unref();
    }

    /** ES-1269: the two columns for reports from the staff phone app. */
    private async addPhoneReportColumns(): Promise<void> {
        try {
            await this.repo.query(`ALTER TABLE support_queries
                ADD COLUMN IF NOT EXISTS client_ref varchar(60), ADD COLUMN IF NOT EXISTS jira_project varchar(20)`);
            await this.repo.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_support_queries_client_ref
                ON support_queries (reporter_username, client_ref) WHERE client_ref IS NOT NULL`);
        } catch (e) {
            this.logger.error(`The support table could not take the columns for phone reports: ${(e as Error).message}`);
        }
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
        if (this.statusTimer) clearInterval(this.statusTimer);
    }

    /**
     * ES-1269: a report from the staff phone app. It goes to the phone app's own Jira space, and the same clientRef from
     * the same person gives the first ticket back instead of making a second one.
     */
    async createFromPhone(dto: CreateSupportQueryDto, clientRef: string, reporter: Reporter, screenshotPath?: string): Promise<{ query: SupportQuery; duplicate: boolean }> {
        const same = { reporterUsername: reporter.username as string, clientRef };
        const existing = await this.repo.findOne({ where: same });
        if (existing) return { query: existing, duplicate: true };
        try {
            const project = process.env.JIRA_STAFF_APP_PROJECT_KEY || 'FSCS';
            return { query: await this.create(dto, reporter, screenshotPath, { clientRef, jiraProject: project }), duplicate: false };
        } catch (e) {
            const twin = await this.repo.findOne({ where: same }); // the same report arriving twice at once
            if (twin) return { query: twin, duplicate: true };
            throw e;
        }
    }

    /** The reports this person sent from the phone app, newest first. */
    listFromPhone(username: string) {
        return this.repo.find({ where: { reporterUsername: username, clientRef: Not(IsNull()) }, order: { createdAt: 'DESC' }, take: 100 });
    }

    /** Saves the query, then delivers in the background so the user is never kept waiting on Jira. */
    async create(dto: CreateSupportQueryDto, reporter: Reporter, screenshotPath?: string, phone?: { clientRef: string; jiraProject: string }): Promise<SupportQuery> {
        const saved = await this.repo.save(
            this.repo.create({
                subject: dto.subject.trim(),
                description: dto.description.trim(),
                module: dto.module?.trim() || null,
                queryType: dto.queryType || 'OTHER',
                priority: dto.priority || 'MEDIUM',
                reporterUserId: reporter.userId,
                reporterUsername: reporter.username,
                reporterRole: reporter.role,
                route: dto.route || null,
                appVersion: dto.appVersion || null,
                clientInfo: dto.clientInfo || null,
                screenshotPath: screenshotPath || null,
                ...phone,
            }),
        );
        await this.history?.save(this.history.create({ queryId: saved.id, status: saved.status || 'OPEN', jiraStatusName: null, source: 'CREATED', changedAt: saved.createdAt }));
        void this.deliver(saved.id);
        return saved;
    }

    /**
     * A query from someone who cannot sign in (login page, locked license). Nothing is trusted: the person's name and
     * contact go into the text, the role is fixed to GUEST, and the same clientRef never makes a second ticket.
     * A server-wide cap stops a flood from one script that rotates addresses.
     */
    async createGuest(dto: CreateGuestSupportQueryDto, ip: string): Promise<{ query: SupportQuery; duplicate: boolean }> {
        const ref = `guest:${dto.clientRef}`;
        const existing = await this.repo.findOne({ where: { route: ref } });
        if (existing) return { query: existing, duplicate: true };

        const recent = await this.repo.count({ where: { reporterRole: 'GUEST', createdAt: MoreThan(new Date(Date.now() - 60 * 60 * 1000)) } });
        if (recent >= GUEST_HOURLY_CAP) {
            throw new HttpException('Too many support requests were received just now. Please call the support team.', HttpStatus.TOO_MANY_REQUESTS);
        }

        const name = dto.reporterName.trim();
        const type = dto.situation === 'FORGOT_PASSWORD' || dto.situation === 'CANNOT_LOGIN' ? 'QUESTION' : 'BUG';
        const description = [
            `RAISED BEFORE LOGIN (${GUEST_SITUATION_LABEL[dto.situation]})`,
            `Name: ${name}`,
            `Contact: ${dto.contact.trim()}`,
            dto.society?.trim() ? `Society / branch: ${dto.society.trim()}` : '',
            dto.raisedAt ? `Pressed Submit on the PC at: ${dto.raisedAt}` : '',
            ip ? `From address: ${ip}` : '',
            '',
            dto.description.trim(),
        ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').slice(0, 5000);

        const saved = await this.repo.save(
            this.repo.create({
                subject: dto.subject.trim(),
                description,
                module: null,
                queryType: type,
                priority: dto.priority || 'MEDIUM',
                reporterUserId: null,
                reporterUsername: `Guest: ${name}`.slice(0, 100),
                reporterRole: 'GUEST',
                route: ref,
                appVersion: dto.appVersion || null,
                clientInfo: dto.clientInfo || null,
                screenshotPath: null,
            }),
        );
        await this.history?.save(this.history.create({ queryId: saved.id, status: saved.status || 'OPEN', jiraStatusName: null, source: 'CREATED', changedAt: saved.createdAt }));
        void this.deliver(saved.id);
        return { query: saved, duplicate: false };
    }

    listMine(username: string) {
        return this.repo.find({ where: { reporterUsername: username }, order: { createdAt: 'DESC' }, take: 100 });
    }

    /** ES-994: an unknown status is refused (it used to answer an empty 200), and the list can be paged. */
    listAll(status?: string, limit = 500, offset = 0) {
        let where: any = {};
        if (status !== undefined && status !== '') {
            const s = String(status).toUpperCase();
            if (!SUPPORT_STATUSES.includes(s)) throw new BadRequestException(`status must be one of ${SUPPORT_STATUSES.join(', ')}`);
            where = { status: s };
        }
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new BadRequestException('limit must be a whole number from 1 to 500');
        if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('offset must be 0 or more');
        return this.repo.find({ where, order: { createdAt: 'DESC', id: 'DESC' }, take: limit, skip: offset });
    }

    async getOne(id: number, reporter: Reporter): Promise<SupportQuery> {
        const q = await this.repo.findOne({ where: { id } });
        if (!q) throw new NotFoundException(`Query #${id} not found`);
        if (!reporter.isAdmin && q.reporterUsername !== reporter.username) {
            throw new ForbiddenException('You can only view your own queries');
        }
        return q;
    }

    /** The moves of one ticket, oldest first. Same visibility rule as getOne. */
    async historyOf(id: number, reporter: Reporter): Promise<SupportQueryStatusHistory[]> {
        await this.getOne(id, reporter);
        return this.history ? this.history.find({ where: { queryId: id }, order: { changedAt: 'ASC', id: 'ASC' } }) : [];
    }

    /**
     * Reads the Jira status of every ticket that is still open. Runs only in a due slot, only when some ticket is open,
     * and never calls Jira otherwise. Returns how many tickets changed.
     */
    async checkStatuses(now: Date = new Date(), force = false): Promise<number> {
        if (this.statusRunning || !this.history || !this.jira.isConfigured()) return 0;
        const last = await this.repo.createQueryBuilder('q').select('MAX(q.status_checked_at)', 'm').getRawOne();
        const slot = force ? now : dueStatusSlot(now, last?.m ? new Date(last.m) : null);
        if (!slot || (!force && this.emptySlots.has(slot.getTime()))) return 0;

        const open = await this.repo.find({ where: { jiraStatus: 'SENT', status: In(['OPEN', 'IN_PROGRESS']) }, order: { id: 'ASC' }, take: 200 });
        const keyed = open.filter((q) => q.jiraKey);
        if (keyed.length === 0) { if (!force) this.emptySlots.add(slot.getTime()); return 0; }

        this.statusRunning = true;
        let changed = 0;
        try {
            for (const q of keyed) {
                try {
                    const s = await this.jira.getIssueStatus(q.jiraKey!);
                    if (!s) { await this.repo.update(q.id, { statusCheckedAt: now }); continue; }
                    const status = mapJiraStatus(s.name, s.category);
                    const moved = status !== q.status || s.name !== q.jiraStatusName;
                    await this.repo.update(q.id, { status, jiraStatusName: s.name, statusCheckedAt: now });
                    if (moved) {
                        await this.history.save(this.history.create({ queryId: q.id, status, jiraStatusName: s.name, source: 'JIRA', changedAt: now }));
                        changed++;
                    }
                } catch (e: any) {
                    this.logger.warn(`Status check failed for ${q.jiraKey}: ${e.message}`);
                }
            }
        } finally {
            this.statusRunning = false;
        }
        return changed;
    }

    /** Admin: reset the attempt counters and deliver again right now. */
    async retry(id: number): Promise<SupportQuery> {
        const q = await this.repo.findOne({ where: { id } });
        if (!q) throw new NotFoundException(`Query #${id} not found`);
        if (q.jiraStatus !== 'SENT') await this.repo.update(id, { jiraStatus: 'PENDING', jiraAttempts: 0 });
        if (q.telegramStatus !== 'SENT') await this.repo.update(id, { telegramStatus: 'PENDING', telegramAttempts: 0 });
        await this.deliver(id);
        return this.repo.findOneOrFail({ where: { id } });
    }

    async retryPending(): Promise<void> {
        const rows = await this.repo.find({
            where: [
                { jiraStatus: In(['PENDING', 'FAILED', 'DISABLED']), jiraAttempts: LessThan(MAX_ATTEMPTS) },
                { telegramStatus: In(['PENDING', 'FAILED', 'DISABLED']), telegramAttempts: LessThan(MAX_ATTEMPTS) },
            ],
            order: { id: 'ASC' },
            take: 20,
        });
        for (const row of rows) await this.deliver(row.id);
    }

    /** Jira first (so the Telegram message can carry the key), each channel independent of the other. */
    private async deliver(id: number): Promise<void> {
        if (this.inFlight.has(id)) return;
        this.inFlight.add(id);
        try {
            const q = await this.repo.findOne({ where: { id } });
            if (!q) return;

            if (q.jiraStatus !== 'SENT' && q.jiraAttempts < MAX_ATTEMPTS) {
                if (!this.alertSettings.flag(JIRA_CREATE)) {
                    // Switched off in Settings: skip for good (not retried), so switching it on never replays old queries.
                    await this.repo.update(id, { jiraStatus: 'SKIPPED', jiraError: 'Ticket creation is switched off in Settings' });
                } else if (!this.jira.isConfigured()) {
                    await this.repo.update(id, { jiraStatus: 'DISABLED', jiraError: 'Jira is not configured (.env)' });
                } else {
                    try {
                        // Create the issue once; keep the key if a later step (attachment) fails.
                        if (!q.jiraKey) {
                            // ES-994: a create whose answer was lost may still have made the ticket: look for it before creating again.
                            q.jiraKey = (await this.jira.findIssueByQueryLabel(q.id, q.jiraProject ?? undefined)) ?? (await this.jira.createIssue({
                                summary: `[Query #${q.id}] [${TYPE_LABEL[q.queryType] || 'Other'}] ${q.subject}`,
                                description: this.jiraBody(q),
                                priority: q.priority,
                                projectKey: q.jiraProject ?? undefined,
                                labels: ['support-query', queryLabel(q.id), `type-${q.queryType.toLowerCase().replace(/_/g, '-')}`, ...(q.module && toJiraLabel(q.module) ? [toJiraLabel(q.module)] : [])],
                            }));
                            await this.repo.update(id, { jiraKey: q.jiraKey });
                        }
                        // ES-994: a failed screenshot upload keeps the ticket FAILED (key is saved, so the retry only re-attaches);
                        // it used to be logged and the ticket was marked SENT with the screenshot lost.
                        if (q.screenshotPath) await this.jira.attachFile(q.jiraKey, q.screenshotPath);
                        await this.repo.update(id, { jiraStatus: 'SENT', jiraError: null });
                    } catch (e: any) {
                        await this.repo.update(id, { jiraStatus: 'FAILED', jiraAttempts: q.jiraAttempts + 1, jiraError: String(e.message).slice(0, 1000) });
                        this.logger.warn(`Jira delivery failed for query #${id}: ${e.message}`);
                    }
                }
            }

            const fresh = await this.repo.findOne({ where: { id } });

            // Discord: one best-effort card per new query (routing/mute/test handled by AlertService).
            // Only for queries raised in the last 10 minutes, so retries after a restart never replay old ones.
            if (fresh && !this.discordNotified.has(id) && Date.now() - new Date(fresh.createdAt).getTime() < 10 * 60 * 1000) {
                this.discordNotified.add(id);
                this.alerts.send('query.new', 'queries', this.discordBody(fresh), 'discord');
            }
            if (fresh && fresh.telegramStatus !== 'SENT' && fresh.telegramAttempts < MAX_ATTEMPTS) {
                if (!this.alertSettings.isEnabled('query.new')) {
                    // Muted in Settings: skip for good (not retried), so turning it back on never replays old queries.
                    await this.repo.update(id, { telegramStatus: 'SKIPPED', telegramError: 'Muted in Settings → Telegram Alerts' });
                } else if (!this.telegram.isConfigured()) {
                    await this.repo.update(id, { telegramStatus: 'DISABLED', telegramError: 'Telegram is not configured (.env)' });
                } else {
                    try {
                        await this.telegram.send(this.telegramBody(fresh));
                        await this.repo.update(id, { telegramStatus: 'SENT', telegramError: null });
                    } catch (e: any) {
                        await this.repo.update(id, { telegramStatus: 'FAILED', telegramAttempts: fresh.telegramAttempts + 1, telegramError: String(e.message).slice(0, 1000) });
                        this.logger.warn(`Telegram delivery failed for query #${id}: ${e.message}`);
                    }
                }
            }
        } finally {
            this.inFlight.delete(id);
        }
    }

    private jiraBody(q: SupportQuery): string {
        return [
            q.description,
            '',
            '--- Context (captured automatically) ---',
            `Query #: ${q.id}`,
            `Raised by: ${q.reporterUsername || 'unknown'} (${q.reporterRole || 'no role'})`,
            `Type: ${TYPE_LABEL[q.queryType] || 'Other'}`,
            `Module: ${q.module || 'not specified'}`,
            `Screen: ${q.route || 'unknown'}`,
            `App version: ${q.appVersion || 'unknown'}`,
            `Client: ${q.clientInfo || 'unknown'}`,
            `Raised at: ${q.createdAt.toISOString()}`,
        ].join('\n');
    }

    /** The same new-query card the other alerts use (Telegram-style HTML, converted for Discord). */
    private discordBody(q: SupportQuery): string {
        const pri = ({ LOW: '🟢', MEDIUM: '🟡', HIGH: '🟠', CRITICAL: '🔴' } as Record<string, string>)[q.priority] || '🟡';
        const priName = q.priority.charAt(0) + q.priority.slice(1).toLowerCase();
        const desc = q.description.length > 400 ? `${q.description.slice(0, 400)}…` : q.description;
        return [
            `🆕 <b>New query SQ-${String(q.id).padStart(5, '0')}</b>`,
            `<b>${esc(q.subject)}</b>`,
            `${pri} ${priName}   ·   🏷 ${esc(TYPE_LABEL[q.queryType] || 'Other')}${q.module ? `   ·   📂 ${esc(q.module)}` : ''}`,
            `👤 ${esc(q.reporterUsername || 'unknown')}${q.appVersion ? `   🖥 v${esc(q.appVersion)}` : ''}`,
            '',
            `<i>${esc(desc)}</i>`,
            q.jiraKey ? `\n🔗 Jira: <code>${esc(q.jiraKey)}</code>` : '',
        ].join('\n');
    }

    private telegramBody(q: SupportQuery): string {
        const link = q.jiraKey && this.jira.isConfigured() ? `\nJira: ${this.jira.browseUrl(q.jiraKey)}` : '';
        return [
            `New ${TYPE_LABEL[q.queryType] || 'query'} #${q.id} [${q.priority}]${q.jiraKey ? ` — ${q.jiraKey}` : ''}`,
            q.subject,
            '',
            `From: ${q.reporterUsername || 'unknown'}${q.module ? ` · ${q.module}` : ''}`,
            q.description.length > 600 ? `${q.description.slice(0, 600)}…` : q.description,
            link,
        ].join('\n');
    }
}
