import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import { join } from 'path';

/**
 * Where Kova AI keeps its own files on the server (the engine, the models and the settings). Outside the backend folder, so a backend
 * update never touches it. KOVA_AI_DIR overrides it.
 */
export const kovaAiDir = (): string => process.env.KOVA_AI_DIR || join(process.env.ProgramData || process.cwd(), 'Fibe', 'kova-ai');

export interface KovaLoadSettings {
  /** off: no slowing down; smart: wait when the server is busy and switch off when it is overloaded; low: always wait for a calm server. */
  mode: 'off' | 'smart' | 'low';
  slowCpu: number; slowSecs: number; // slow the AI down above this CPU % for this long
  offCpu: number; offMins: number; resumeCpu: number; // switch off above this CPU % for this long; back on below resumeCpu
  concurrent: number; queueMax: number; perUserPerHour: number; maxWaitSecs: number;
  /** The AI may use at most this much memory (GB). A model that needs more is refused. */
  memoryLimitGb: number;
}
export const DEFAULT_LOAD: KovaLoadSettings = { mode: 'smart', slowCpu: 75, slowSecs: 20, offCpu: 90, offMins: 3, resumeCpu: 60, concurrent: 1, queueMax: 20, perUserPerHour: 30, maxWaitSecs: 90, memoryLimitGb: 10 };
interface StoredSettings { enabled?: boolean; managed?: boolean; model?: string; load?: Partial<KovaLoadSettings> }

/**
 * The local AI settings, read every time they are needed (cached for 2 seconds), so a change made by the setup buttons takes effect at once,
 * without restarting the backend. Order: the settings file written by the setup > the .env file > the default.
 */
export class KovaLocalConfig {
  private cache: { at: number; value: StoredSettings } | null = null;

  constructor(private readonly config: ConfigService, private readonly dir: string = kovaAiDir()) {}

  private stored(): StoredSettings {
    const now = Date.now();
    if (this.cache && now - this.cache.at < 2000) return this.cache.value;
    let value: StoredSettings = {};
    try { value = JSON.parse(fs.readFileSync(join(this.dir, 'settings.json'), 'utf8')) || {}; } catch { /* no file yet */ }
    this.cache = { at: now, value };
    return value;
  }

  private env(key: string): string { return String(this.config.get<string>(key) || '').trim(); }
  private hasCloudKeys(): boolean { return !!(this.env('GEMINI_API_KEYS') || this.env('GROQ_API_KEY') || this.env('TOGETHER_API_KEY')); }

  /** The local model is switched on (by the setup or by LOCAL_AI_ENABLED=true). */
  enabled(): boolean {
    const s = this.stored();
    if (typeof s.enabled === 'boolean') return s.enabled;
    return this.env('LOCAL_AI_ENABLED').toLowerCase() === 'true';
  }

  /** For the setup card only: on a server with nothing configured at all the local AI is what the person needs to set up. */
  wantsLocal(): boolean {
    if (this.enabled()) return true;
    const s = this.stored();
    if (typeof s.enabled === 'boolean') return false;
    return !this.env('LOCAL_AI_ENABLED') && !this.hasCloudKeys();
  }

  only(): boolean { return this.enabled() && this.env('LOCAL_AI_ONLY').toLowerCase() === 'true'; }
  baseUrl(): string { return (this.env('LOCAL_AI_URL') || 'http://127.0.0.1:11434').replace(/\/+$/, ''); }
  chatUrl(): string { return `${this.baseUrl()}/v1/chat/completions`; }
  model(): string { return this.stored().model || this.env('LOCAL_AI_MODEL') || 'qwen2.5:3b'; }
  timeoutMs(): number { return Number(this.env('LOCAL_AI_TIMEOUT_MS')) || 120000; }
  /** The engine was installed by the Kova setup, so the backend starts and watches it. */
  /** The administrator switched the AI off on purpose (master switch). An install that never used the local AI is not "switched off". */
  switchedOff(): boolean { return this.stored().enabled === false; }

  managed(): boolean { return this.stored().managed === true; }

  /** The load settings with every missing or silly value replaced by its default. */
  load(): KovaLoadSettings {
    const s = this.stored().load ?? {};
    const num = (v: unknown, d: number, min: number, max: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d; };
    const d = DEFAULT_LOAD;
    return {
      mode: s.mode === 'off' || s.mode === 'low' || s.mode === 'smart' ? s.mode : d.mode,
      slowCpu: num(s.slowCpu, d.slowCpu, 30, 99), slowSecs: num(s.slowSecs, d.slowSecs, 0, 600),
      offCpu: num(s.offCpu, d.offCpu, 50, 100), offMins: num(s.offMins, d.offMins, 1, 60), resumeCpu: num(s.resumeCpu, d.resumeCpu, 10, 95),
      concurrent: num(s.concurrent, d.concurrent, 1, 4), queueMax: num(s.queueMax, d.queueMax, 1, 200),
      perUserPerHour: num(s.perUserPerHour, d.perUserPerHour, 1, 1000), maxWaitSecs: num(s.maxWaitSecs, d.maxWaitSecs, 5, 600),
      memoryLimitGb: num(s.memoryLimitGb, d.memoryLimitGb, 1, 512),
    };
  }

  save(patch: StoredSettings): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const next = { ...this.stored(), ...patch };
    fs.writeFileSync(join(this.dir, 'settings.json'), JSON.stringify(next, null, 2));
    this.cache = { at: Date.now(), value: next };
  }
}
