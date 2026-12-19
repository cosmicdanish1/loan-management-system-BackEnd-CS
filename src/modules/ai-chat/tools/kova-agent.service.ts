import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KovaResult, KovaGroup } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';
import { KovaLocalConfig } from '../kova-local-config';

export type KovaAgentReply =
  | { kind: 'result'; result: KovaResult }
  | { kind: 'message'; text: string };

const MAX_QUESTION_CHARS = 500;
/** With this many tools or fewer, the model chooses among all of them in one step. */
const MAX_FLAT_TOOLS = 60;

// A small model is far more reliable when it answers with ONE WORD than when it must fill a function schema (tested
// 2026-12-19: qwen2.5:3b returned nothing and qwen2.5:1.5b copied the schema for the function form).
const routerPrompt = (groups: Array<{ group: string; description: string }>) =>
  'You route requests for the FIBE society application. Reply with exactly ONE word: the group that fits the request, ' +
  'or the word none if nothing fits.\nGroups:\n' +
  groups.map((g) => `${g.group} - ${g.description}`).join('\n');

const TOOL_PROMPT =
  'You operate the FIBE society application by calling ONE function. Use only values the person actually wrote; ' +
  'never invent a member number, date or name. If the request does not fit any function, reply that you cannot help. ' +
  'You never change data: you only look things up. Dates are YYYY-MM-DD. Member and case numbers are digits only.';

/**
 * Turns a plain-language request into one registry tool call, using the LOCAL model only (ES-1181).
 * Two steps so a small model never sees the whole list: (1) pick a group, (2) pick a tool of that group and fill its
 * parameters. Our registry then checks the person's rights, validates every value and runs the read-only service.
 */
@Injectable()
export class KovaAgentService implements OnModuleInit {
  private readonly logger = new Logger(KovaAgentService.name);
  private readonly cfg: KovaLocalConfig;
  private get enabled(): boolean { return this.cfg.enabled(); }
  private get url(): string { return this.cfg.chatUrl(); }
  private get model(): string { return this.cfg.model(); }
  private get timeoutMs(): number { return this.cfg.timeoutMs(); }

  constructor(
    private readonly registry: KovaToolRegistry,
    config: ConfigService,
  ) {
    this.cfg = new KovaLocalConfig(config);
  }

  private warming: Promise<void> | null = null;
  private warmedAt = 0;

  /** A little after the backend starts, load the model and its tool list once, so the first real question is not the slow one. */
  onModuleInit(): void {
    const t = setTimeout(() => { void this.warmUp(); }, 15000);
    t.unref?.();
  }

  /**
   * Sends the fixed system prompt and tool list with a one-word question, so the model is loaded and the prompt is already processed
   * (the engine keeps it, and the real questions only add their own words). Without a graphics card this takes minutes the first time,
   * so it must never run in front of a person (ES-1204). Safe to call again; never throws.
   */
  warmUp(): Promise<void> {
    if (this.warming) return this.warming;
    if (!this.enabled) return Promise.resolve();
    const started = Date.now();
    this.warming = (async () => {
      try {
        const defs = this.registry.definitionsFor(null);
        if (!defs.length) return;
        await this.callModel(TOOL_PROMPT, 'hello', defs, 1);
        this.warmedAt = Date.now();
        this.logger.log(`Kova AI: warm-up done in ${Math.round((Date.now() - started) / 1000)} s (${defs.length} tools)`);
      } catch (e: any) {
        this.logger.warn(`Kova AI: warm-up did not finish: ${e?.message || e}`);
      } finally { this.warming = null; }
    })();
    return this.warming;
  }

  /** True while the model has not answered anything since the backend started: the next question may take a while. */
  isCold(): boolean { return this.warmedAt === 0; }

  async ask(question: string, who: { userId: number; username?: string }): Promise<KovaAgentReply> {
    const text = String(question ?? '').trim().slice(0, MAX_QUESTION_CHARS);
    if (!text) return { kind: 'message', text: 'Please type what you would like Kova AI to look up.' };
    if (!this.enabled) return { kind: 'message', text: 'Kova AI tools need the local model. Ask your administrator to turn it on in Settings.' };

    const allowed = await this.registry.allowedActionsOf(who.userId);
    const groups = this.registry.groupsFor(allowed);
    if (groups.length === 0) return { kind: 'message', text: 'No Kova AI tools are available for your user level.' };

    // Few tools: show them all at once. Routing by group only pays off when the list is long, and a small model
    // routes worse than it picks (tested 2026-12-19, qwen2.5:3b with 2 groups). Re-evaluate the limit in ES-1186.
    let group: KovaGroup | undefined;
    if (groups.length > 1 && this.registry.countFor(allowed) > MAX_FLAT_TOOLS) {
      const routed = await this.callModel(routerPrompt(groups), text, undefined, 8);
      const word = (routed.content || '').toLowerCase();
      const hit = groups.find((g) => new RegExp(`\\b${g.group}\\b`).test(word));
      if (!hit) return { kind: 'message', text: 'I can only look things up in the application, and I could not match that request to anything I can look up.' };
      group = hit.group;
    }

    const defs = this.registry.definitionsFor(allowed, group);
    const call = await this.callModel(TOOL_PROMPT, text, defs);
    if (!call.name || !defs.some((d) => d.function.name === call.name)) {
      return { kind: 'message', text: call.content || 'I could not match that request to something I can look up.' };
    }

    const result = await this.registry.execute(call.name, call.args, { userId: who.userId, username: who.username, userText: text }, allowed);
    return { kind: 'result', result };
  }

  private async callModel(
    system: string,
    user: string,
    tools?: unknown[],
    maxTokens?: number,
  ): Promise<{ name?: string; args?: Record<string, any>; content?: string }> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        ...(tools && { tools }),
        ...(maxTokens && { max_tokens: maxTokens }),
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`${this.model} ${res.status}`);
    const data: any = await res.json();
    const msg = data?.choices?.[0]?.message;
    const tc = msg?.tool_calls?.[0]?.function;
    if (!tc?.name) return { content: typeof msg?.content === 'string' ? msg.content : undefined };
    let args: Record<string, any> = {};
    try {
      args = typeof tc.arguments === 'string' ? JSON.parse(tc.arguments) : tc.arguments || {};
    } catch {
      this.logger.warn(`Kova: the model sent arguments that are not JSON for ${tc.name}`);
    }
    return { name: tc.name, args };
  }
}
