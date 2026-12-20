import { HttpException, HttpStatus, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import * as os from 'os';
import * as fs from 'fs';
import { join } from 'path';
import { KovaLocalConfig, KovaLoadSettings, kovaAiDir } from './kova-local-config';
import { KovaAgentService } from './tools/kova-agent.service';
import { AlertBridge } from '../alerts/alert-bridge';

/**
 * Keeps the AI a guest on the server (ES-1209). Measures the CPU, memory and graphics card, slows the AI down when the server is busy,
 * switches it off by itself when the server is overloaded (and back on when it is calm), and puts every AI question into one fair line.
 */
export type KovaLoadState = 'normal' | 'busy' | 'auto_off';
export interface KovaSample { t: number; server: number; ai: number }

const SAMPLE_MS = 5000;
const KEEP_SAMPLES = 720; // one hour
const RESUME_HOLD_MS = 60000;

interface Waiter { userId: number; at: number; start: () => void; fail: (e: Error) => void; timer: NodeJS.Timeout }

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]!; };
const p95 = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!; };
// expected: a state chosen by the administrator or the load guard, not a fault (ES-1239), so it is logged at warn, never error
const busyError = (msg: string, code = HttpStatus.SERVICE_UNAVAILABLE) => new HttpException({ statusCode: code, message: msg, expected: true }, code);

@Injectable()
export class KovaLoadService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KovaLoadService.name);
  readonly cfg: KovaLocalConfig;
  private timer: NodeJS.Timeout | null = null;
  private state: KovaLoadState = 'normal';
  private samples: KovaSample[] = [];
  private lastCpu: { idle: number; total: number } | null = null;
  private lastAi: { cpuSecs: number; at: number } | null = null;
  private highSince: number | null = null;
  private overSince: number | null = null;
  private calmSince: number | null = null;
  private aiCpu = 0;
  private aiMemGb = 0;
  private gpu: { util: number; memUsedGb: number; memTotalGb: number } | null = null;
  private running = 0;
  private queue: Waiter[] = [];
  private activeUsers = new Set<number>();
  private asked = new Map<number, number[]>();
  private durations: number[] = [];
  private answers: Array<{ at: number; ms: number }> = [];
  /** Every answer of today (time and length), for the saved tiles. */
  private todayAnswers: Array<{ at: number; ms: number }> = [];
  private pausedAt: number | null = null;
  private slowAt: number | null = null;
  private slowSent = false;
  private awayFirst = 0;
  private awayCount = 0;
  private fit: { at: number; model: string; needGb: number | null } | null = null;
  private today = new Date().toDateString();
  private askedToday = 0;

  constructor(config: ConfigService, @Optional() private readonly agent?: KovaAgentService) {
    this.cfg = new KovaLocalConfig(config);
  }

  /** Today's numbers live in a small file, so a backend restart does not reset the tiles (the answer times are not stored anywhere else). */
  private statsFile(): string { return join(kovaAiDir(), 'load-stats.json'); }

  restoreStats(now: number = Date.now()): void {
    try {
      const j = JSON.parse(fs.readFileSync(this.statsFile(), 'utf8'));
      if (j?.day !== new Date(now).toDateString()) return;
      this.today = j.day;
      this.askedToday = Math.max(0, Number(j.asked) || 0);
      this.todayAnswers = (Array.isArray(j.answers) ? j.answers : []).filter((x: any) => Number.isFinite(Number(x?.at)) && Number.isFinite(Number(x?.ms))).map((x: any) => ({ at: Number(x.at), ms: Number(x.ms) })).slice(-500);
      this.durations = (Array.isArray(j.answers) ? j.answers : []).map((x: any) => Number(x?.ms)).filter((n: number) => Number.isFinite(n) && n >= 0).slice(-500);
      this.answers = (Array.isArray(j.answers) ? j.answers : []).filter((x: any) => Number.isFinite(Number(x?.at)) && Number.isFinite(Number(x?.ms)) && now - Number(x.at) < 3600000).map((x: any) => ({ at: Number(x.at), ms: Number(x.ms) }));
    } catch { /* no file yet, or unreadable: start from zero */ }
  }

  private saveStats(): void {
    try {
      fs.mkdirSync(kovaAiDir(), { recursive: true });
      const tmp = `${this.statsFile()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ day: this.today, asked: this.askedToday, answers: this.todayAnswers.slice(-500) }));
      fs.renameSync(tmp, this.statsFile());
    } catch { /* the tiles are a convenience: never break an answer for them */ }
  }

  onModuleInit(): void {
    this.restoreStats();
    void this.modelNeedGb();
    this.timer = setInterval(() => { void this.tick(); }, SAMPLE_MS);
    this.timer.unref?.();
  }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }

  // ---- measuring ---------------------------------------------------------------------------------------------------------------------
  private readServerCpu(): number | null {
    let idle = 0, total = 0;
    for (const c of os.cpus()) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
    const prev = this.lastCpu;
    this.lastCpu = { idle, total };
    if (!prev || total <= prev.total) return null;
    return Math.round((1 - (idle - prev.idle) / (total - prev.total)) * 100);
  }

  /** The engine's own CPU and memory (Windows: its process list). Never throws. */
  protected probeEngine(): Promise<{ cpuSecs: number; memGb: number } | null> {
    if (process.platform !== 'win32') return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$p=Get-Process -Name 'ollama*','llama*' -ErrorAction SilentlyContinue; if($p){ ($p|Measure-Object CPU -Sum).Sum; ($p|Measure-Object WorkingSet64 -Sum).Sum } "], { timeout: 6000, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        const [cpu, mem] = String(out).trim().split(/\s+/).map(Number);
        resolve(Number.isFinite(cpu) && Number.isFinite(mem) ? { cpuSecs: cpu!, memGb: Math.round((mem! / 1024 ** 3) * 10) / 10 } : null);
      });
    });
  }

  protected probeGpu(): Promise<{ util: number; memUsedGb: number; memTotalGb: number } | null> {
    return new Promise((resolve) => {
      execFile('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 4000, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        const [u, used, total] = String(out).split('\n')[0]!.split(',').map((x) => Number(x.trim()));
        resolve([u, used, total].every((n) => Number.isFinite(n)) ? { util: u!, memUsedGb: Math.round((used! / 1024) * 10) / 10, memTotalGb: Math.round((total! / 1024) * 10) / 10 } : null);
      });
    });
  }

  private async tick(): Promise<void> {
    const server = this.readServerCpu();
    if (server === null) return;
    if (this.cfg.enabled()) void this.modelNeedGb();
    const now = Date.now();
    if (this.cfg.enabled() && this.state !== 'auto_off') {
      const e = await this.probeEngine();
      if (e) {
        if (this.lastAi && now > this.lastAi.at) this.aiCpu = Math.max(0, Math.min(100, Math.round(((e.cpuSecs - this.lastAi.cpuSecs) / ((now - this.lastAi.at) / 1000) / os.cpus().length) * 100)));
        this.lastAi = { cpuSecs: e.cpuSecs, at: now };
        this.aiMemGb = e.memGb;
      } else { this.aiCpu = 0; this.aiMemGb = 0; this.lastAi = null; }
      this.gpu = await this.probeGpu();
    } else { this.aiCpu = 0; this.aiMemGb = 0; }
    this.record(server, now);
    const limit = this.cfg.load().memoryLimitGb;
    if (this.aiMemGb > limit) { this.logger.warn(`Kova AI: the engine uses ${this.aiMemGb} GB, over the ${limit} GB limit. Unloading the model.`); this.aiMemGb = 0; void this.unloadModel(); }
  }

  /** One measurement: keep it for the graph and run the rules. Public so a test can feed it numbers. */
  record(serverCpu: number, now: number = Date.now()): void {
    this.samples.push({ t: now, server: serverCpu, ai: this.aiCpu });
    if (this.samples.length > KEEP_SAMPLES) this.samples.shift();
    const day = new Date(now).toDateString();
    if (day !== this.today) { this.today = day; this.askedToday = 0; this.durations = []; this.todayAnswers = []; }
    this.evaluate(serverCpu, now);
  }

  // ---- the rules --------------------------------------------------------------------------------------------------------------------
  private evaluate(cpu: number, now: number): void {
    const s = this.cfg.load();
    const before = this.state;
    if (s.mode === 'off' || !this.cfg.enabled()) {
      this.highSince = this.overSince = this.calmSince = null;
      if (this.state !== 'normal' && s.mode === 'off') this.state = 'normal';
    } else if (this.state === 'auto_off') {
      if (cpu < s.resumeCpu) { this.calmSince ??= now; if (now - this.calmSince >= RESUME_HOLD_MS) { this.state = 'normal'; this.calmSince = null; this.overSince = null; } } else this.calmSince = null;
    } else {
      this.highSince = cpu > s.slowCpu ? (this.highSince ?? now) : null;
      this.overSince = s.mode === 'smart' && cpu > s.offCpu ? (this.overSince ?? now) : null;
      if (this.overSince !== null && now - this.overSince >= s.offMins * 60000) { this.state = 'auto_off'; this.calmSince = null; }
      else this.state = this.highSince !== null && (s.mode === 'low' || now - this.highSince >= s.slowSecs * 1000) ? 'busy' : 'normal';
    }
    if (this.state !== before) {
      this.logger.warn(`Kova AI load: ${before} -> ${this.state} (server CPU ${cpu}%)`);
      if (this.state === 'auto_off') { this.failAll(busyError('The AI is paused because the server is overloaded. It comes back by itself when the load is calm.')); void this.unloadModel(); }
      if (before === 'auto_off' && this.state === 'normal') void this.agent?.warmUp();
      this.announce(before, cpu, now, s);
    }
    this.watch(cpu, now);
    this.pump();
  }

  /** Alerts for Telegram and Discord (ES-1240). Never throws and never blocks the rules. */
  private announce(before: KovaLoadState, cpu: number, now: number, s: KovaLoadSettings): void {
    try {
      const a = AlertBridge.get();
      if (this.state === 'auto_off') { this.pausedAt = now; a?.aiNote({ autoOff: true }); a?.aiPaused({ cpu, limit: s.offCpu, mins: s.offMins }); }
      if (before === 'auto_off' && this.state !== 'auto_off') { a?.aiResumed({ pausedMins: Math.max(1, Math.round((now - (this.pausedAt ?? now)) / 60000)) }); this.pausedAt = null; }
      if (this.state === 'busy' && before !== 'busy') { this.slowAt = now; this.slowSent = false; }
    } catch { /* an alert problem must never break the AI */ }
  }

  /** Long slow-downs, the 10-minute summary of people turned away, and slow answers over the last hour. */
  private watch(cpu: number, now: number): void {
    try {
      const a = AlertBridge.get();
      if (!a) return;
      if (this.slowAt !== null) {
        const mins = Math.round((now - this.slowAt) / 60000);
        if (this.state === 'busy' && !this.slowSent && now - this.slowAt >= a.aiParam('ai.slow') * 60000) { this.slowSent = true; a.aiSlowStart({ mins, cpu }); }
        if (this.state !== 'busy') { a.aiNote({ slowMins: Math.max(0, mins) }); if (this.slowSent) a.aiSlowEnd({ mins }); this.slowAt = null; this.slowSent = false; }
      }
      if (this.awayCount > 0 && now - this.awayFirst >= 600000) { a.aiTurnedAway({ count: this.awayCount, mins: 10 }); this.awayCount = 0; }
      this.answers = this.answers.filter((x) => now - x.at < 3600000);
      if (this.answers.length >= 5) {
        const med = median(this.answers.map((x) => x.ms)), lim = a.aiParam('ai.answers');
        if (med >= lim * 1000) a.aiSlowAnswers({ medianSecs: Math.round(med / 1000), limitSecs: lim });
      }
    } catch { /* ignore */ }
  }

  private turnedAway(): void {
    if (this.awayCount === 0) this.awayFirst = Date.now();
    this.awayCount++;
    try { AlertBridge.get()?.aiNote({ turnedAway: 1 }); } catch { /* ignore */ }
  }

  getState(): KovaLoadState { return this.state; }

  /** What the model needs in memory (GB): its file plus working memory for a question. Null when the engine cannot say. Cached for a minute. */
  async modelNeedGb(): Promise<number | null> {
    const model = this.cfg.model();
    if (this.fit && this.fit.model === model && Date.now() - this.fit.at < 60000) return this.fit.needGb;
    let needGb: number | null = null;
    try {
      const r = await fetch(`${this.cfg.baseUrl()}/api/tags`, { signal: AbortSignal.timeout(3000) });
      const tags: any = await r.json();
      const m = (tags?.models ?? []).find((x: any) => String(x?.name ?? x?.model ?? '').toLowerCase() === model.toLowerCase());
      if (m && Number(m.size) > 0) needGb = Math.round((Number(m.size) / 1024 ** 3 * 1.3 + 0.8) * 10) / 10;
    } catch { /* engine not reachable: the normal setup messages explain it */ }
    this.fit = { at: Date.now(), model, needGb };
    return needGb;
  }

  /** Throws when the installed model needs more memory than the administrator allowed. Uses the last answer of the engine (refreshed in the background) so asking stays instant. */
  private assertFits(limitGb: number): void {
    void this.modelNeedGb();
    const need = this.fit?.model === this.cfg.model() ? this.fit.needGb : null;
    if (need !== null && need > limitGb) { try { AlertBridge.get()?.aiModelRefused({ model: this.cfg.model(), needGb: need, limitGb }); } catch { /* ignore */ } }
    if (need !== null && need > limitGb) throw busyError(`The AI model needs about ${need} GB of memory, more than the ${limitGb} GB allowed in the AI settings. Ask your administrator.`);
  }

  // ---- the line ---------------------------------------------------------------------------------------------------------------------
  /** Runs one AI question in turn. Throws a plain 503/429 message the chat shows as it is. */
  async run<T>(userId: number, work: () => Promise<T>): Promise<T> {
    const s = this.cfg.load();
    if (!this.cfg.enabled()) throw busyError('Kova AI is switched off by the administrator.');
    if (this.state === 'auto_off') throw busyError('The AI is paused because the server is overloaded. It comes back by itself when the load is calm.');
    this.assertFits(s.memoryLimitGb);
    const now = Date.now();
    const mine = (this.asked.get(userId) ?? []).filter((t) => now - t < 3600000);
    if (mine.length >= s.perUserPerHour) throw busyError(`You reached the limit of ${s.perUserPerHour} AI questions per hour. Try again later.`, HttpStatus.TOO_MANY_REQUESTS);
    if (this.activeUsers.has(userId)) throw busyError('You already have a question in line. Wait for its answer first.', HttpStatus.TOO_MANY_REQUESTS);
    if (this.queue.length >= s.queueMax) { this.turnedAway(); }
    if (this.queue.length >= s.queueMax) throw busyError('The assistant is busy right now. Try again in a minute.');
    mine.push(now);
    this.asked.set(userId, mine);
    this.activeUsers.add(userId);
    try {
      await new Promise<void>((start, fail) => {
        const timer = setTimeout(() => { this.queue = this.queue.filter((w) => w.timer !== timer); this.turnedAway(); fail(busyError('The assistant is too busy to answer in time. Try again in a minute.')); }, s.maxWaitSecs * 1000);
        timer.unref?.();
        this.queue.push({ userId, at: now, start, fail, timer });
        this.pump();
      });
      const began = Date.now();
      try { return await work(); } finally { this.running--; const took = Date.now() - began; this.durations.push(took); this.answers.push({ at: Date.now(), ms: took }); try { AlertBridge.get()?.aiNote({ question: took }); } catch { /* ignore */ }
         if (this.durations.length > 500) this.durations.shift(); this.askedToday++; this.todayAnswers.push({ at: Date.now(), ms: took }); this.saveStats(); this.pump(); }
    } finally { this.activeUsers.delete(userId); }
  }

  /** For the help chat: when the administrator switched the AI off, nothing answers (not even a cloud provider); otherwise only the local model goes through the line. */
  guard<T>(userId: number, work: () => Promise<T>): Promise<T> {
    if (this.cfg.switchedOff()) return Promise.reject(busyError('Kova AI is switched off by the administrator.'));
    return this.cfg.enabled() ? this.run(userId, work) : work();
  }

  private pump(): void {
    const s = this.cfg.load();
    while (this.queue.length && this.running < s.concurrent && this.state === 'normal') {
      const w = this.queue.shift()!;
      clearTimeout(w.timer);
      this.running++;
      w.start();
    }
  }

  private failAll(e: Error): void {
    for (const w of this.queue.splice(0)) { clearTimeout(w.timer); w.fail(e); }
  }

  /** Place in line for a person who is waiting (1 = next), or null. */
  positionOf(userId: number): number | null {
    const i = this.queue.findIndex((w) => w.userId === userId);
    return i < 0 ? null : i + 1;
  }

  // ---- master switch ---------------------------------------------------------------------------------------------------------------
  async setEnabled(on: boolean, who: string): Promise<void> {
    const was = this.cfg.enabled();
    this.cfg.save({ enabled: on });
    if (was !== on) { try { AlertBridge.get()?.aiSwitched({ on, by: who }); } catch { /* ignore */ } }
    this.logger.log(`Kova AI: ${who} switched the AI ${on ? 'ON' : 'OFF'}`);
    if (on) { this.state = 'normal'; this.calmSince = this.overSince = this.highSince = null; void this.agent?.warmUp(); }
    else { this.failAll(busyError('Kova AI was switched off by the administrator.')); await this.unloadModel(); }
  }

  /** Takes the model out of memory so the server is free (works for any Ollama). */
  async unloadModel(): Promise<void> {
    try {
      await fetch(`${this.cfg.baseUrl()}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.cfg.model(), keep_alive: 0 }), signal: AbortSignal.timeout(5000) });
    } catch { /* engine not running: nothing to free */ }
  }

  saveLoad(patch: Partial<KovaLoadSettings>, who: string): KovaLoadSettings {
    const cur = this.cfg.load();
    const merged = { ...cur, ...Object.fromEntries(Object.entries(patch ?? {}).filter(([k]) => k in cur)) } as KovaLoadSettings;
    (this.cfg as any).save({ load: merged });
    const next = this.cfg.load();
    this.logger.log(`Kova AI: ${who} changed the load settings`);
    const names: Record<string, string> = { mode: 'Mode', slowCpu: 'Slow down above CPU %', slowSecs: 'Slow down after (s)', offCpu: 'Switch off above CPU %', offMins: 'Switch off after (min)', resumeCpu: 'Resume below CPU %', concurrent: 'Answered at the same time', queueMax: 'Questions allowed in the line', perUserPerHour: 'Questions per person per hour', maxWaitSecs: 'Longest wait (s)', memoryLimitGb: 'Memory limit (GB)' };
    const changes = (Object.keys(next) as Array<keyof KovaLoadSettings>).filter((k) => next[k] !== cur[k]).map((k) => ({ label: names[k] ?? k, from: cur[k], to: next[k] }));
    try { if (changes.length) AlertBridge.get()?.aiSettingsChanged({ by: who, changes }); } catch { /* ignore */ }
    this.pump();
    return next;
  }

  // ---- what the settings screen shows ---------------------------------------------------------------------------------------------
  status() {
    const last = this.samples[this.samples.length - 1];
    return {
      enabled: this.cfg.enabled(),
      state: this.cfg.enabled() ? this.state : ('off' as const),
      settings: this.cfg.load(),
      cpu: { server: last?.server ?? null, ai: this.aiCpu },
      memory: { aiGb: this.aiMemGb, limitGb: this.cfg.load().memoryLimitGb, needGb: this.fit?.needGb ?? null, totalGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10 },
      gpu: this.gpu,
      cores: os.cpus().length,
      responseMs: { median: median(this.durations), p95: p95(this.durations), max: this.durations.length ? Math.max(...this.durations) : 0 },
      askedToday: this.askedToday,
      queue: { waiting: this.queue.length, running: this.running },
      history: this.samples.filter((_, i, a) => i % 6 === 0 || i === a.length - 1).map((x) => ({ t: x.t, server: x.server, ai: x.ai })),
      at: new Date().toISOString(),
    };
  }
}
