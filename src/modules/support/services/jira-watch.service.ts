import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { JiraClientService, JiraIssueSnapshot } from './jira-client.service';
import { mapJiraStatus } from './support-query.service';
import { JiraTicketWatch } from '../entities/jira-ticket-watch.entity';
import { SupportQuery } from '../entities/support-query.entity';
import { SupportQueryStatusHistory } from '../entities/support-query-status-history.entity';
import { AlertSettingsService } from '../../alerts/alert-settings.service';
import { AlertService, esc } from '../../alerts/alert.service';
import { runAsJob } from '../../../common/logging/job-context';

export const WATERMARK_KEY = '__watermark__';
export const POLL_INTERVAL_MS = 5 * 60 * 1000;
/** After a longer stop the gap is not replayed: the poll starts fresh instead of announcing a week of old changes. */
export const MAX_GAP_MINUTES = 7 * 24 * 60;

export interface SeenState {
    statusName: string | null;
    lastCommentId: string | null;
}

export interface JiraChange {
    isNew: boolean;
    statusChanged: boolean;
    newComment: boolean;
}

/**
 * What is worth announcing about one ticket, given what was announced before (null = never seen).
 * A ticket never seen before is "new" only when it was created since the last poll and was not raised through the
 * Support Desk (those already have their own card); otherwise it is only remembered, silently.
 */
export function classifyJiraChange(prev: SeenState | null, cur: { statusName: string; commentId: string | null; createdMs: number }, watermarkMs: number, appRaised: boolean): JiraChange {
    if (!prev) {
        return { isNew: !appRaised && cur.createdMs >= watermarkMs - 60_000, statusChanged: false, newComment: false };
    }
    const statusChanged = !!prev.statusName && !!cur.statusName && prev.statusName !== cur.statusName;
    // Compare as numbers: deleting the newest comment makes the "last" one an older id, which is not a new comment.
    const newComment = !!cur.commentId && (!prev.lastCommentId || Number(cur.commentId) > Number(prev.lastCommentId));
    return { isNew: false, statusChanged, newComment };
}

/**
 * ES-41: polls Jira every few minutes for tickets changed since the last poll and announces, on the alerts channels,
 * tickets created by hand, status changes and new comments. Works on LAN installs (outbound calls only, no public URL).
 * A ticket raised through the Support Desk also gets its status updated in My Queries at once.
 */
@Injectable()
export class JiraWatchService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(JiraWatchService.name);
    private timer?: NodeJS.Timeout;
    private running = false;

    constructor(
        @InjectRepository(JiraTicketWatch) private readonly watch: Repository<JiraTicketWatch>,
        @InjectRepository(SupportQuery) private readonly queries: Repository<SupportQuery>,
        @InjectRepository(SupportQueryStatusHistory) private readonly history: Repository<SupportQueryStatusHistory>,
        private readonly jira: JiraClientService,
        private readonly alertSettings: AlertSettingsService,
        private readonly alerts: AlertService,
    ) { }

    onModuleInit() {
        this.timer = setInterval(() => runAsJob('jira-watch', () => this.poll()).catch((e) => this.logger.warn(`Jira poll failed: ${e.message}`)), POLL_INTERVAL_MS);
        this.timer.unref();
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
    }

    /** One poll. Returns how many announcements were sent. */
    async poll(now: Date = new Date()): Promise<number> {
        if (this.running || !this.jira.isConfigured()) return 0;
        this.running = true;
        try {
            const mark = await this.watch.findOne({ where: { issueKey: WATERMARK_KEY } });
            const anyOn = ['jira.new', 'jira.status', 'jira.comment'].some((k) => this.alertSettings.isEnabled(k));
            const gapMin = mark ? (now.getTime() - mark.seenAt.getTime()) / 60000 : Infinity;
            // First run, a very long stop, or every Jira alert switched off: start fresh, announce nothing.
            if (!mark || gapMin > MAX_GAP_MINUTES || !anyOn) {
                await this.saveWatermark(now);
                return 0;
            }

            const issues = await this.jira.searchRecentlyUpdated(gapMin + 2);
            const known = issues.length ? await this.watch.find({ where: { issueKey: In(issues.map((i) => i.key)) } }) : [];
            const byKey = new Map(known.map((k) => [k.issueKey, k]));
            const appRows = issues.length ? await this.queries.find({ where: { jiraKey: In(issues.map((i) => i.key)) } }) : [];
            const appByKey = new Map(appRows.map((q) => [q.jiraKey as string, q]));

            let sent = 0;
            for (const issue of issues) {
                const prev = byKey.get(issue.key);
                const app = appByKey.get(issue.key);
                const change = classifyJiraChange(
                    prev ? { statusName: prev.statusName, lastCommentId: prev.lastCommentId } : null,
                    { statusName: issue.statusName, commentId: issue.lastComment?.id ?? null, createdMs: issue.createdMs },
                    mark.seenAt.getTime(),
                    !!app,
                );
                if (change.isNew) { this.alerts.send('jira.new', 'queries', this.newBody(issue)); sent++; }
                if (change.statusChanged) { this.alerts.send('jira.status', 'queries', this.statusBody(issue, prev!.statusName!)); sent++; }
                if (change.newComment && !change.isNew) { this.alerts.send('jira.comment', 'queries', this.commentBody(issue)); sent++; }
                if (app && (change.statusChanged || (!prev && app.jiraStatusName !== issue.statusName))) await this.applyToQuery(app, issue, now);

                await this.watch.save(this.watch.create({
                    issueKey: issue.key,
                    statusName: issue.statusName || null,
                    lastCommentId: issue.lastComment?.id ?? prev?.lastCommentId ?? null,
                    seenAt: now,
                }));
            }
            // Only after everything above worked, so a failed poll is retried over the same window.
            await this.saveWatermark(now);
            return sent;
        } finally {
            this.running = false;
        }
    }

    private async saveWatermark(now: Date) {
        await this.watch.save(this.watch.create({ issueKey: WATERMARK_KEY, statusName: null, lastCommentId: null, seenAt: now }));
    }

    /** The ticket was raised from the Support Desk: My Queries follows Jira without waiting for the three daily checks. */
    private async applyToQuery(q: SupportQuery, issue: JiraIssueSnapshot, now: Date) {
        const status = mapJiraStatus(issue.statusName, issue.statusCategory);
        const moved = status !== q.status || issue.statusName !== q.jiraStatusName;
        await this.queries.update(q.id, { status, jiraStatusName: issue.statusName, statusCheckedAt: now });
        if (moved) {
            await this.history.save(this.history.create({ queryId: q.id, status, jiraStatusName: issue.statusName, source: 'JIRA', changedAt: now }));
        }
    }

    private link(key: string): string {
        return `\n🔗 ${this.jira.browseUrl(key)}`;
    }

    private newBody(i: JiraIssueSnapshot): string {
        return [
            `🆕 <b>New Jira ticket ${esc(i.key)}</b>`,
            `<b>${esc(i.summary)}</b>`,
            `🏷 ${esc(i.issueType || 'Ticket')}${i.priority ? `   ·   ${esc(i.priority)}` : ''}${i.creator ? `   ·   👤 ${esc(i.creator)}` : ''}`,
            `Status: ${esc(i.statusName)}`,
            this.link(i.key),
        ].join('\n');
    }

    private statusBody(i: JiraIssueSnapshot, from: string): string {
        return [
            `🔄 <b>${esc(i.key)}</b> moved <i>${esc(from)}</i> → <b>${esc(i.statusName)}</b>`,
            esc(i.summary),
            this.link(i.key),
        ].join('\n');
    }

    private commentBody(i: JiraIssueSnapshot): string {
        const text = (i.lastComment?.text || '').trim();
        return [
            `💬 <b>New comment on ${esc(i.key)}</b>${i.lastComment?.author ? ` by ${esc(i.lastComment.author)}` : ''}`,
            esc(i.summary),
            '',
            `<i>${esc(text.length > 400 ? `${text.slice(0, 400)}…` : text)}</i>`,
            this.link(i.key),
        ].join('\n');
    }
}
