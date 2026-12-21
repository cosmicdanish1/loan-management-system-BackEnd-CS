import { Injectable, Logger, Optional } from '@nestjs/common';
import { bodyShape } from '../../../common/logging/redact';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthService } from '../../auth/auth.service';
import {
  KOVA_GROUPS,
  KOVA_ROW_CAP,
  KovaAuditEntry,
  KovaCallContext,
  KovaGroup,
  KovaNeedsInput,
  KovaParam,
  KovaResult,
  KovaTool,
  KovaToolOutput,
} from './kova-tool.types';
import { decideShape, leadSentence } from './kova-shape';

const TOOL_NAME = /^[a-z][a-z0-9_]{2,40}$/;

/** letters and digits only, lower case: "610 031-521" and "610031521" compare equal */
const norm = (s: string): string => s.toLowerCase().replace(/[\s,.\-_/]+/g, '');

/**
 * Registry of the tools Kova AI may use (ES-1181).
 *
 * Guarantees:
 *  - read-only: register() refuses anything that is not a GET read path, so no create / update / delete tool can exist;
 *  - rights: a tool runs only for a person whose own menu rights include one of its actions (administrator levels are unrestricted);
 *  - arguments: validated against the tool's schema; unknown keys are dropped; a missing or invented value becomes a question;
 *  - size: at most KOVA_ROW_CAP rows come back, the rest is reported as truncated;
 *  - audit: every call produces one entry (no row data) for the audit table.
 */
/** Parameters whose name says it all; the common rules (dates, digits) are in the system prompt instead of 30 copies. */
const OBVIOUS_PARAMS = new Set(['fromDate', 'toDate', 'date', 'asOnDate', 'closureDate', 'year', 'days', 'query', 'windowName', 'topic', 'problem', 'search', 'username']);

@Injectable()
export class KovaToolRegistry {
  private readonly logger = new Logger(KovaToolRegistry.name);
  private readonly tools = new Map<string, KovaTool>();
  private readonly auditListeners: Array<(e: KovaAuditEntry) => void> = [];

  constructor(
    @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
    @Optional() private readonly authService?: AuthService,
  ) {}

  register(tool: KovaTool): void {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`Kova tool name "${tool.name}" must be snake_case, 3 to 41 characters`);
    if (this.tools.has(tool.name)) throw new Error(`Kova tool "${tool.name}" is already registered`);
    if (tool.readOnly !== true) throw new Error(`Kova tool "${tool.name}" must be read-only`);
    if (!tool.source || (tool.source.http !== 'GET' && tool.source.http !== 'POST_READ')) throw new Error(`Kova tool "${tool.name}" must wrap a GET read path (or a POST_READ report)`);
    if (!KOVA_GROUPS[tool.group]) throw new Error(`Kova tool "${tool.name}" has an unknown group "${tool.group}"`);
    for (const r of tool.required) {
      if (!(r in tool.parameters)) throw new Error(`Kova tool "${tool.name}" requires "${r}" which is not a parameter`);
    }
    this.tools.set(tool.name, tool);
  }

  onAudit(listener: (e: KovaAuditEntry) => void): void {
    this.auditListeners.push(listener);
  }

  all(): KovaTool[] {
    return [...this.tools.values()];
  }

  /** The menu actions the person holds: null = unrestricted (administrator level). Same rule as MenuRightGuard. */
  async allowedActionsOf(userId: number): Promise<string[] | null> {
    if (!this.dataSource || !this.authService) return [];
    const rows = await this.dataSource.query(`SELECT userlevelid FROM usermaster WHERE userid = $1`, [userId]);
    if (!rows.length) return [];
    return this.authService.getAllowedActions(userId, Number(rows[0].userlevelid));
  }

  /**
   * The list the model sees. ONE fixed list in registration order (sorting A-Z lowered routing, tested): the same text for every administrator-level user and the same for every other
   * user, so the model's prompt cache stays valid between questions and between users (a different list per user made every first
   * question slow on a computer without a graphics card, ES-1204). A tool the person has no right to is still refused when it is run.
   */
  private listed(tool: KovaTool, allowed: string[] | null): boolean {
    return tool.adminOnly ? allowed === null : true;
  }

  private permitted(tool: KovaTool, allowed: string[] | null): boolean {
    if (tool.adminOnly) return allowed === null;
    if (allowed === null) return true;
    if (tool.requiredActions.length === 0) return true;
    return tool.requiredActions.some((a) => allowed.includes(a));
  }

  /** Step 1 of the two-step routing: only the groups that hold at least one tool this person may use. */
  groupsFor(allowed: string[] | null): Array<{ group: KovaGroup; description: string }> {
    const seen = new Set<KovaGroup>();
    for (const t of this.tools.values()) if (this.permitted(t, allowed)) seen.add(t.group);
    return [...seen].map((group) => ({ group, description: KOVA_GROUPS[group] }));
  }

  /** How many tools this person may use (decides whether routing by group is needed at all). */
  countFor(allowed: string[] | null): number {
    return this.all().filter((t) => this.permitted(t, allowed)).length;
  }

  /**
   * The tools this person may use, in the OpenAI "tools" format the local model reads: those of one group (step 2 of the
   * two-step routing), or all of them when no group is given (used while there are only a few tools).
   */
  definitionsFor(allowed: string[] | null, group?: KovaGroup) {
    return this.all()
      .filter((t) => (!group || t.group === group) && this.listed(t, allowed))
      .map((t) => ({
        type: 'function' as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: {
            type: 'object',
            properties: Object.fromEntries(
              Object.entries(t.parameters).map(([k, p]) => [
                k,
                { type: p.type, ...(OBVIOUS_PARAMS.has(k) ? {} : { description: p.description }), ...(p.enum && { enum: p.enum }) },
              ]),
            ),
            required: t.required,
          },
        },
      }));
  }

  async execute(name: string, rawArgs: unknown, ctx: KovaCallContext, allowedIn?: string[] | null): Promise<KovaResult> {
    const started = Date.now();
    const tool = this.tools.get(name);
    if (!tool) return this.finish(ctx, name, {}, started, { status: 'error', tool: name, message: `Unknown tool "${name}"` });

    const allowed = allowedIn !== undefined ? allowedIn : await this.allowedActionsOf(ctx.userId);
    if (!this.permitted(tool, allowed)) {
      return this.finish(ctx, name, {}, started, {
        status: 'denied',
        tool: name,
        message: 'Your user level does not have the right to use this function. Ask an administrator.',
      });
    }

    const checked = this.validate(tool, rawArgs, ctx);
    if (checked.missing.length) {
      return this.finish(ctx, name, checked.args, started, { status: 'needs_input', tool: name, missing: checked.missing, args: checked.args });
    }

    try {
      const out = await tool.run(checked.args, { ...ctx, allowed });
      const rows = out.rows.slice(0, KOVA_ROW_CAP);
      if (out.rows.length > KOVA_ROW_CAP) this.logger.warn(`Kova tool ${name} hit the row cap: ${out.rows.length} rows found, ${KOVA_ROW_CAP} returned`);
      return this.finish(ctx, name, checked.args, started, {
        status: 'ok',
        tool: name,
        title: out.title,
        columns: out.columns,
        rows,
        totalRows: out.rows.length,
        truncated: out.rows.length > KOVA_ROW_CAP,
        summary: out.summary,
        ...this.presentation(out, rows.length),
        source: { service: tool.source.service, method: tool.source.method, at: new Date().toISOString() },
        ...(out.openActions?.length ? { openActions: out.openActions } : {}),
        args: checked.args,
      });
    } catch (err: any) {
      if (err instanceof KovaNeedsInput) {
        return this.finish(ctx, name, checked.args, started, {
          status: 'needs_input',
          tool: name,
          missing: [{ param: err.param, question: err.question }],
          args: checked.args,
        });
      }
      this.logger.warn(`Kova tool ${name} failed: ${err?.message}`);
      return this.finish(ctx, name, checked.args, started, {
        status: 'error',
        tool: name,
        message: typeof err?.getStatus === 'function' && err.message ? String(err.message) : 'The request could not be completed.',
      });
    }
  }

  /** How the answer is shown (decided here, never by the model): a sentence for one short row, else lead sentence, cards, chart and table. */
  private presentation(out: KovaToolOutput, shown: number) {
    const { shape, chart } = decideShape(out);
    const lead = leadSentence(out, shown, out.rows.length);
    return { shape, ...(lead ? { lead } : {}), ...(out.cards?.length ? { cards: out.cards } : {}), ...(chart ? { chart } : {}), ...(out.compare ? { compare: true } : {}) };
  }

  /** Unknown keys are dropped; wrong types, patterns and invented values become questions. */
  private validate(tool: KovaTool, raw: unknown, ctx: KovaCallContext) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const args: Record<string, unknown> = {};
    const missing: Array<{ param: string; question: string }> = [];
    const userNorm = norm(ctx.userText || '');

    for (const [key, p] of Object.entries(tool.parameters)) {
      const v = this.coerce(p, input[key]);
      const ask = (why: string) => {
        if (tool.required.includes(key)) missing.push({ param: key, question: why });
      };
      if (v === undefined) {
        ask(`Please tell me: ${p.description}`);
        continue;
      }
      if (p.fromUserText && !userNorm.includes(norm(String(v)))) {
        ask(`Please tell me: ${p.description}`);
        continue;
      }
      args[key] = v;
    }
    return { args, missing };
  }

  private coerce(p: KovaParam, v: unknown): string | number | boolean | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    if (p.type === 'integer') {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isInteger(n)) return undefined;
      if (p.minimum !== undefined && n < p.minimum) return undefined;
      if (p.maximum !== undefined && n > p.maximum) return undefined;
      return n;
    }
    if (p.type === 'boolean') {
      if (typeof v === 'boolean') return v;
      if (v === 'true') return true;
      if (v === 'false') return false;
      return undefined;
    }
    if (typeof v !== 'string' && typeof v !== 'number') return undefined;
    const s = String(v).trim();
    if (!s) return undefined;
    if (p.minLength !== undefined && s.length < p.minLength) return undefined;
    if (p.maxLength !== undefined && s.length > p.maxLength) return undefined;
    if (p.enum && !p.enum.includes(s)) return undefined;
    if (p.pattern && !new RegExp(p.pattern).test(s)) return undefined;
    return s;
  }

  private finish(ctx: KovaCallContext, tool: string, args: Record<string, unknown>, started: number, result: KovaResult): KovaResult {
    const entry: KovaAuditEntry = {
      at: new Date().toISOString(),
      userId: ctx.userId,
      username: ctx.username,
      tool,
      // ES-1203: names and kinds only (text becomes [text:N]); what a person typed or a member number never reaches the log or the table
      args: (bodyShape(args) ?? {}) as Record<string, unknown>,
      status: result.status,
      rowCount: result.status === 'ok' ? result.rows.length : 0,
      durationMs: Date.now() - started,
      message: result.status === 'error' || result.status === 'denied' ? result.message : undefined,
    };
    this.logger.log(`kova-audit ${JSON.stringify(entry)}`);
    for (const l of this.auditListeners) {
      try {
        l(entry);
      } catch (e: any) {
        this.logger.warn(`Kova audit listener failed: ${e?.message}`);
      }
    }
    return result;
  }
}
