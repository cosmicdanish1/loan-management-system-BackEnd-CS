import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import { join } from 'path';

/**
 * Where Kova AI keeps its own files on the server (the engine, the models and the settings). Outside the backend folder, so a backend
 * update never touches it. KOVA_AI_DIR overrides it.
 */
export const kovaAiDir = (): string => process.env.KOVA_AI_DIR || join(process.env.ProgramData || process.cwd(), 'Fibe', 'kova-ai');

interface StoredSettings { enabled?: boolean; managed?: boolean; model?: string }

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
  managed(): boolean { return this.stored().managed === true; }

  save(patch: StoredSettings): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const next = { ...this.stored(), ...patch };
    fs.writeFileSync(join(this.dir, 'settings.json'), JSON.stringify(next, null, 2));
    this.cache = { at: Date.now(), value: next };
  }
}
