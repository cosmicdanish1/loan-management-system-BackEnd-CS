import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fs } from 'fs';
import { basename } from 'path';

export interface JiraIssueInput {
    summary: string;
    description: string;
    priority: string; // LOW | MEDIUM | HIGH | CRITICAL
    labels?: string[];
    /** Another Jira space than JIRA_PROJECT_KEY. */
    projectKey?: string;
}

const PRIORITY_MAP: Record<string, string> = {
    LOW: 'Low',
    MEDIUM: 'Medium',
    HIGH: 'High',
    CRITICAL: 'Highest',
};

export interface JiraIssueSnapshot {
    key: string;
    summary: string;
    statusName: string;
    statusCategory: string;
    issueType: string;
    priority: string;
    creator: string;
    createdMs: number;
    lastComment: { id: string; author: string; text: string } | null;
}

/** Jira writes times like 2026-10-11T22:21:01.765+0530 (no colon in the offset); Date.parse wants one. */
export function parseJiraTime(v: unknown): number {
    const t = Date.parse(String(v || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    return Number.isNaN(t) ? 0 : t;
}

/**
 * ES-994: Jira rejects labels that hold spaces or odd characters, and one bad label fails the whole create.
 * Keeps letters, digits and _ . : - ; everything else becomes "-". Returns '' when nothing usable is left.
 */
export function toJiraLabel(text: string): string {
    return String(text || '').trim().replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

/** The label that ties a Jira ticket to one support query, so a lost response never makes a second ticket. */
export function queryLabel(queryId: number): string {
    return `sq-${queryId}`;
}

/** The plain text of a Jira rich-text (ADF) body. */
export function adfToText(node: any): string {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (node.type === 'text') return String(node.text || '');
    if (node.type === 'hardBreak') return '\n';
    const inner = Array.isArray(node.content) ? node.content.map(adfToText).join('') : '';
    return ['paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.type) ? inner + '\n' : inner;
}

/** Thin wrapper over the Jira Cloud REST API (v3). Credentials come only from .env. */
@Injectable()
export class JiraClientService {
    private readonly logger = new Logger(JiraClientService.name);

    constructor(private readonly config: ConfigService) { }

    isConfigured(): boolean {
        return !!(this.baseUrl && this.config.get('JIRA_EMAIL') && this.config.get('JIRA_API_TOKEN') && this.projectKey);
    }

    private get baseUrl(): string {
        return (this.config.get<string>('JIRA_BASE_URL') || '').replace(/\/+$/, '');
    }

    private get projectKey(): string {
        return this.config.get<string>('JIRA_PROJECT_KEY') || '';
    }

    private get authHeader(): string {
        const raw = `${this.config.get('JIRA_EMAIL')}:${this.config.get('JIRA_API_TOKEN')}`;
        return `Basic ${Buffer.from(raw).toString('base64')}`;
    }

    /** What the Settings window may show about the connection (never the token or e-mail). */
    describe() {
        return {
            configured: this.isConfigured(),
            site: this.baseUrl.replace(/^https?:\/\//, ''),
            projectKey: this.projectKey,
            issueType: this.config.get<string>('JIRA_ISSUE_TYPE') || 'Task',
        };
    }

    /** Checks the credentials and that the project exists, without creating anything. */
    async testConnection(): Promise<{ ok: boolean; message: string }> {
        if (!this.isConfigured()) return { ok: false, message: 'Jira is not configured on the server (.env).' };
        const get = (path: string) => fetch(`${this.baseUrl}${path}`, {
            headers: { Authorization: this.authHeader, Accept: 'application/json' },
            signal: AbortSignal.timeout(10000),
        });
        try {
            const me = await get('/rest/api/3/myself');
            if (me.status === 401 || me.status === 403) return { ok: false, message: 'Jira rejected the e-mail or API token (check JIRA_EMAIL and JIRA_API_TOKEN, the token may have expired).' };
            if (!me.ok) return { ok: false, message: `Jira answered ${me.status} when checking the login.` };
            const who = (await me.json() as any).displayName || 'the configured user';
            const project = await get(`/rest/api/3/project/${encodeURIComponent(this.projectKey)}`);
            if (project.status === 404) return { ok: false, message: `Signed in as ${who}, but project "${this.projectKey}" was not found.` };
            if (!project.ok) return { ok: false, message: `Signed in as ${who}, but the project check answered ${project.status}.` };
            const name = (await project.json() as any).name || this.projectKey;
            return { ok: true, message: `Connected as ${who}. Project: ${name} (${this.projectKey}).` };
        } catch (e: any) {
            return { ok: false, message: `Could not reach Jira (${e.cause?.code || e.name}).` };
        }
    }

    browseUrl(key: string): string {
        return `${this.baseUrl}/browse/${key}`;
    }

    /** Creates the issue and returns its key (e.g. "ES-31"). Throws with Jira's message on failure. */
    async createIssue(input: JiraIssueInput): Promise<string> {
        const fields: Record<string, any> = {
            project: { key: input.projectKey || this.projectKey },
            issuetype: { name: this.config.get('JIRA_ISSUE_TYPE') || 'Task' },
            summary: input.summary.slice(0, 250),
            description: this.toAdf(input.description),
            labels: input.labels || [],
            priority: { name: PRIORITY_MAP[input.priority] || 'Medium' },
        };

        let res = await this.post('/rest/api/3/issue', { fields });
        // Some projects do not put Priority on the create screen: retry once without it.
        if (!res.ok) {
            const text = await res.text();
            if (/priority/i.test(text)) {
                delete fields.priority;
                res = await this.post('/rest/api/3/issue', { fields });
            } else {
                throw new Error(`Jira ${res.status}: ${text.slice(0, 500)}`);
            }
        }
        if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 500)}`);
        const body: any = await res.json();
        return body.key;
    }

    /** ES-994: the ticket already created for this query (found by its sq-<id> label), or null. Throws when Jira cannot be asked. */
    async findIssueByQueryLabel(queryId: number, projectKey?: string): Promise<string | null> {
        const res = await fetch(`${this.baseUrl}/rest/api/3/search/jql`, {
            method: 'POST',
            headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                jql: `project = "${projectKey || this.projectKey}" AND labels = "${queryLabel(queryId)}" ORDER BY created ASC`,
                fields: ['summary'],
                maxResults: 1,
            }),
            signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const body: any = await res.json();
        return body.issues?.[0]?.key ? String(body.issues[0].key) : null;
    }

    async attachFile(issueKey: string, filePath: string): Promise<void> {
        const buf = await fs.readFile(filePath);
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(buf)]), basename(filePath));
        const res = await fetch(`${this.baseUrl}/rest/api/3/issue/${issueKey}/attachments`, {
            method: 'POST',
            headers: { Authorization: this.authHeader, 'X-Atlassian-Token': 'no-check' },
            body: form,
            // a Jira that accepts the connection and never answers must not freeze delivery for good (ES-433)
            signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`Jira attachment ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }

    /** The current status of one issue: its name and its category (new / indeterminate / done). Null when the issue no longer exists. */
    async getIssueStatus(issueKey: string): Promise<{ name: string; category: string } | null> {
        const res = await fetch(`${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status`, {
            headers: { Authorization: this.authHeader, Accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const s: any = (await res.json() as any)?.fields?.status;
        if (!s?.name) return null;
        return { name: String(s.name), category: String(s.statusCategory?.key || '') };
    }

    /**
     * Tickets of the configured project that changed in the last `minutes` minutes (relative, so Jira's own time zone
     * does not matter). Oldest change first; at most 5 pages of 100.
     */
    async searchRecentlyUpdated(minutes: number): Promise<JiraIssueSnapshot[]> {
        const out: JiraIssueSnapshot[] = [];
        let token: string | undefined;
        for (let page = 0; page < 5; page++) {
            const res = await fetch(`${this.baseUrl}/rest/api/3/search/jql`, {
                method: 'POST',
                headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                    jql: `project = "${this.projectKey}" AND updated >= -${Math.max(1, Math.ceil(minutes))}m ORDER BY updated ASC`,
                    fields: ['summary', 'status', 'issuetype', 'priority', 'creator', 'created', 'comment'],
                    maxResults: 100,
                    ...(token ? { nextPageToken: token } : {}),
                }),
                signal: AbortSignal.timeout(20000),
            });
            if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
            const body: any = await res.json();
            for (const i of body.issues || []) {
                const f = i.fields || {};
                const comments: any[] = f.comment?.comments || [];
                const last = comments.length ? comments[comments.length - 1] : null;
                out.push({
                    key: String(i.key),
                    summary: String(f.summary || ''),
                    statusName: f.status?.name ? String(f.status.name) : '',
                    statusCategory: String(f.status?.statusCategory?.key || ''),
                    issueType: String(f.issuetype?.name || ''),
                    priority: String(f.priority?.name || ''),
                    creator: String(f.creator?.displayName || ''),
                    createdMs: parseJiraTime(f.created),
                    lastComment: last ? { id: String(last.id), author: String(last.author?.displayName || ''), text: adfToText(last.body).slice(0, 500) } : null,
                });
            }
            token = body.nextPageToken;
            if (!token || body.isLast) break;
        }
        return out;
    }

    private post(path: string, body: unknown) {
        return fetch(`${this.baseUrl}${path}`, {
            method: 'POST',
            headers: {
                Authorization: this.authHeader,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
    }

    /** Jira v3 requires Atlassian Document Format; one paragraph per line. */
    private toAdf(text: string) {
        const paragraphs = text.split(/\r?\n/).map((line) => ({
            type: 'paragraph',
            content: line ? [{ type: 'text', text: line }] : [],
        }));
        return { type: 'doc', version: 1, content: paragraphs };
    }
}
