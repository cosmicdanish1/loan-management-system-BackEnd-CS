import { BadRequestException, ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import { AlertBridge } from '../alerts/alert-bridge';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { KovaLocalConfig } from './kova-local-config';
import { KovaAgentService } from './tools/kova-agent.service';
import { KovaEngineService, type KovaEngineJob } from './kova-engine.service';

/**
 * Kova AI setup status (ES-1187, phase 1). The AI model is too big for the installers and the Git push, so the backend and the
 * frontend ship without it. This service only LOOKS: is the local AI engine (Ollama) running on this server, is the model there,
 * what hardware does the server have. It never downloads or installs anything (later phases do, for an administrator only).
 */
export type KovaSetupState = 'disabled' | 'engine_missing' | 'model_missing' | 'ready';

export interface KovaSetupStep { title: string; detail: string; url?: string; command?: string }

export interface KovaSetupStatus {
  state: KovaSetupState;
  engine: { reachable: boolean; version: string | null };
  model: { wanted: string; installed: boolean; installedModels: string[] };
  running: { loaded: boolean; onGpu: boolean | null };
  hardware: { ramGb: number; freeDiskGb: number | null; cpuCores: number; gpu: { name: string; memoryGb: number } | null };
  recommended: { model: string; reason: string; expectation: string };
  steps: KovaSetupStep[];
  pull: KovaPullJob;
  /** The engine install (phase 3): can the button be used here, and how far is it. */
  install: { canInstall: boolean; managed: boolean; job: KovaEngineJob | null };
  checkedAt: string;
}

export type KovaPullState = 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
/** The model download on the server (phase 2). One at a time; only the approved models; started by an administrator. */
export interface KovaPullJob {
  state: KovaPullState;
  model: string | null;
  percent: number | null;
  completedBytes: number;
  totalBytes: number;
  message: string;
  error: string | null;
  startedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download/OllamaSetup.exe';
/** Only these models can be downloaded by the button, whatever the settings say. Disk needed = about twice the model (download plus unpacking). */
export const APPROVED_MODELS: Record<string, { sizeGb: number }> = { 'qwen2.5:3b': { sizeGb: 2 }, 'qwen2.5:1.5b': { sizeGb: 1 } };
const STALL_MS = 120000;
const MODEL_SIZE_TEXT: Record<string, string> = { 'qwen2.5:3b': 'about 2 GB', 'qwen2.5:1.5b': 'about 1 GB' };

/** The default is the 3B; very small servers get the 1.5B (light mode). The 7B and 0.5B are not offered (owner decision 2026-12-19). */
export function recommendModel(ramGb: number, gpu: { memoryGb: number } | null): { model: string; reason: string; expectation: string } {
  if (ramGb < 8) {
    return { model: 'qwen2.5:1.5b', reason: `This server has ${ramGb} GB of memory; the lighter model fits better.`, expectation: 'Light mode: simple lookups only. On a CPU the first answer after a restart can take about a minute, later ones a few seconds.' };
  }
  if (gpu) {
    return { model: 'qwen2.5:3b', reason: `A graphics card (${gpu.memoryGb} GB) was found; the engine uses it automatically when it can.`, expectation: 'Answers in about one to two seconds.' };
  }
  return { model: 'qwen2.5:3b', reason: 'No graphics card was found, so the model runs on the processor.', expectation: 'Without a graphics card the first answer after a restart can take up to 2 minutes; later answers about 10 seconds.' };
}

/** Reads "name, memory MiB" lines of `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(text: string): { name: string; memoryGb: number } | null {
  const line = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes(','));
  if (!line) return null;
  const i = line.lastIndexOf(',');
  const mib = Number(line.slice(i + 1).trim());
  const name = line.slice(0, i).trim();
  if (!name || !Number.isFinite(mib) || mib <= 0) return null;
  return { name, memoryGb: Math.round((mib / 1024) * 10) / 10 };
}

/** Adds up the lines of Ollama's pull stream (one JSON object per line): per-layer totals, an overall percent that never goes backwards. */
export class PullProgress {
  private layers = new Map<string, { total: number; completed: number }>();
  private best = 0;
  status = '';
  error: string | null = null;
  finished = false;

  feed(line: any): void {
    if (!line || typeof line !== 'object') return;
    if (typeof line.error === 'string') { this.error = line.error; return; }
    if (typeof line.status === 'string') { this.status = line.status; if (line.status === 'success') this.finished = true; }
    if (typeof line.digest === 'string' && Number(line.total) > 0) this.layers.set(line.digest, { total: Number(line.total), completed: Math.min(Number(line.completed) || 0, Number(line.total)) });
  }

  totals(): { total: number; completed: number; percent: number | null } {
    let total = 0; let completed = 0;
    for (const l of this.layers.values()) { total += l.total; completed += l.completed; }
    if (this.finished) return { total, completed: total, percent: 100 };
    if (!total) return { total: 0, completed: 0, percent: null };
    this.best = Math.max(this.best, Math.min(99, Math.floor((completed / total) * 100)));
    return { total, completed, percent: this.best };
  }
}

const idleJob = (): KovaPullJob => ({ state: 'idle', model: null, percent: null, completedBytes: 0, totalBytes: 0, message: '', error: null, startedBy: null, startedAt: null, finishedAt: null });

export function decideState(enabled: boolean, engineReachable: boolean, modelInstalled: boolean): KovaSetupState {
  if (!enabled) return 'disabled';
  if (!engineReachable) return 'engine_missing';
  return modelInstalled ? 'ready' : 'model_missing';
}

export function buildSteps(state: KovaSetupState, wanted: string): KovaSetupStep[] {
  if (state === 'ready' || state === 'disabled') return [];
  const size = MODEL_SIZE_TEXT[wanted] ?? 'a few GB';
  const steps: KovaSetupStep[] = [];
  if (state === 'engine_missing') {
    steps.push({ title: 'Install the AI engine on the server', detail: 'Do this on the computer where the backend runs, not on a staff PC. Download the installer, run it and finish the setup.', url: OLLAMA_DOWNLOAD_URL });
  }
  steps.push({ title: `Download the AI model (${size})`, detail: 'Still on the server, open Command Prompt or PowerShell and run this command. It needs internet and takes a few minutes.', command: `ollama pull ${wanted}` });
  steps.push({ title: 'Check again', detail: 'When the download finishes, press Check again. Kova AI starts working at once; nothing needs to be restarted.' });
  return steps;
}

const withTimeout = async (url: string, ms = 2500): Promise<any | null> => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
};

const run = (cmd: string, args: string[], ms = 3000): Promise<string | null> =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: ms, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });

@Injectable()
export class KovaSetupService {
  private readonly logger = new Logger(KovaSetupService.name);
  private readonly cfg: KovaLocalConfig;
  private get enabled(): boolean { return this.cfg.wantsLocal(); }
  private get base(): string { return this.cfg.baseUrl(); }
  private get wanted(): string { return this.cfg.model(); }
  private lastLogged: KovaSetupState | null = null;
  private current: KovaPullJob = idleJob();
  private abort: AbortController | null = null;

  constructor(config: ConfigService, @Optional() private readonly engine?: KovaEngineService, @Optional() private readonly agent?: KovaAgentService) {
    this.cfg = new KovaLocalConfig(config);
  }

  async status(): Promise<KovaSetupStatus> {
    const [version, tags, ps, smi, freeDiskGb] = await Promise.all([
      withTimeout(`${this.base}/api/version`),
      withTimeout(`${this.base}/api/tags`),
      withTimeout(`${this.base}/api/ps`),
      run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']),
      this.freeDiskGb(),
    ]);
    const reachable = !!version || !!tags;
    const installedModels: string[] = Array.isArray(tags?.models) ? tags.models.map((m: any) => String(m?.name ?? m?.model ?? '')).filter(Boolean) : [];
    // "qwen2.5:3b" may be listed as "qwen2.5:3b" or with a registry prefix; a bare name means ":latest".
    const norm = (n: string) => (n.includes(':') ? n : `${n}:latest`).toLowerCase();
    const installed = installedModels.some((m) => norm(m) === norm(this.wanted) || norm(m).endsWith(`/${norm(this.wanted)}`));
    const loaded: any[] = Array.isArray(ps?.models) ? ps.models.filter((m: any) => norm(String(m?.name ?? '')) === norm(this.wanted)) : [];
    const gpu = smi ? parseNvidiaSmi(smi) : null;
    const ramGb = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
    const state = decideState(this.enabled, reachable, installed);
    // logged when the state changes, not on every check (every chat window asks)
    if (state !== this.lastLogged) {
      if (state === 'engine_missing' || state === 'model_missing') this.logger.warn(`Kova AI setup: ${state} (model ${this.wanted}, engine ${this.base})`);
      else this.logger.log(`Kova AI setup: ${state}`);
      this.lastLogged = state;
    }
    return {
      state,
      engine: { reachable, version: typeof version?.version === 'string' ? version.version : null },
      model: { wanted: this.wanted, installed, installedModels },
      running: { loaded: loaded.length > 0, onGpu: loaded.length ? Number(loaded[0]?.size_vram) > 0 : null },
      hardware: { ramGb, freeDiskGb, cpuCores: os.cpus().length, gpu },
      recommended: recommendModel(ramGb, gpu),
      steps: buildSteps(state, this.wanted),
      pull: this.pullJob(),
      install: { canInstall: !!this.engine && this.engine.supported() && !reachable, managed: this.cfg.managed(), job: this.engine ? this.engine.job() : null },
      checkedAt: new Date().toISOString(),
    };
  }

  pullJob(): KovaPullJob { return { ...this.current }; }

  /** Starts the download of the configured model in the background. Resolves at once with the job; progress is read with pullJob(). */
  async startPull(username: string): Promise<KovaPullJob> {
    if (!this.enabled) throw new BadRequestException('Local AI is switched off (LOCAL_AI_ENABLED).');
    if (this.current.state === 'running') throw new ConflictException('A download is already running.');
    const approved = APPROVED_MODELS[this.wanted];
    if (!approved) throw new BadRequestException(`The model ${this.wanted} is not on the approved list (${Object.keys(APPROVED_MODELS).join(', ')}).`);
    const tags = await withTimeout(`${this.base}/api/tags`);
    if (!tags) throw new BadRequestException('The AI engine is not running on this server. Install and start it first (step 1), then try again.');
    const names: string[] = Array.isArray(tags.models) ? tags.models.map((m: any) => String(m?.name ?? '')) : [];
    if (names.some((n) => n.toLowerCase() === this.wanted)) throw new BadRequestException('The model is already downloaded.');
    const free = await this.freeDiskGbAt(os.homedir());
    if (free !== null && free < approved.sizeGb * 2.5) throw new BadRequestException(`Not enough free disk space: ${free} GB free, about ${approved.sizeGb * 2.5} GB needed.`);

    this.abort = new AbortController();
    this.current = { ...idleJob(), state: 'running', model: this.wanted, message: 'Starting…', startedBy: username, startedAt: new Date().toISOString() };
    this.logger.log(`Kova AI: ${username} started the download of ${this.wanted} from the Ollama registry`);
    void this.runPull(this.wanted, this.abort);
    return this.pullJob();
  }

  cancelPull(username: string): KovaPullJob {
    if (this.current.state !== 'running' || !this.abort) throw new BadRequestException('No download is running.');
    this.logger.log(`Kova AI: ${username} cancelled the download of ${this.current.model}`);
    this.current = { ...this.current, state: 'cancelled', message: 'Cancelled. Press Download to continue; what is already downloaded is kept.', finishedAt: new Date().toISOString() };
    this.abort.abort();
    return this.pullJob();
  }

  private async runPull(model: string, abort: AbortController): Promise<void> {
    const progress = new PullProgress();
    let stall: NodeJS.Timeout | undefined;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => abort.abort(new Error('no data for 2 minutes')), STALL_MS); };
    const update = () => {
      if (this.abort !== abort || this.current.state !== 'running') return; // cancelled meanwhile
      const t = progress.totals();
      this.current = { ...this.current, percent: t.percent, completedBytes: t.completed, totalBytes: t.total, message: progress.status || 'Downloading…' };
    };
    try {
      arm();
      const res = await fetch(`${this.base}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: true }), signal: abort.signal });
      if (!res.ok || !res.body) throw new Error(`the engine answered ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm();
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try { progress.feed(JSON.parse(line)); } catch { /* a partial or odd line is skipped */ }
          update();
        }
      }
      if (buf.trim()) { try { progress.feed(JSON.parse(buf)); } catch { /* ignore */ } }
      if (this.abort !== abort || this.current.state !== 'running') return;
      if (progress.error) throw new Error(progress.error);
      if (!progress.finished) throw new Error('the download ended before the engine confirmed it');
      const t = progress.totals();
      this.current = { ...this.current, state: 'done', percent: 100, completedBytes: t.total, totalBytes: t.total, message: 'Downloaded.', finishedAt: new Date().toISOString() };
      void this.agent?.warmUp(); // the model is there: load it now so the first question is not the slow one
      this.logger.log(`Kova AI: the model ${model} was downloaded`);
      try { AlertBridge.get()?.aiJob({ what: 'model download', ok: true, by: (this.current as any).startedBy }); } catch { /* ignore */ }
    } catch (e: any) {
      if (this.abort !== abort || this.current.state !== 'running') return; // cancelled by the administrator
      const why = String(e?.cause?.message || e?.message || e);
      this.current = { ...this.current, state: 'failed', error: why, message: 'The download stopped.', finishedAt: new Date().toISOString() };
      this.logger.warn(`Kova AI: the download of ${model} failed: ${why}`);
      try { AlertBridge.get()?.aiJob({ what: 'model download', ok: false, by: (this.current as any).startedBy, detail: why }); } catch { /* ignore */ }
    } finally {
      clearTimeout(stall);
      if (this.abort === abort) this.abort = null;
    }
  }

  private async freeDiskGbAt(dir: string): Promise<number | null> {
    try {
      const s: any = await (fs.promises as any).statfs(dir);
      return Math.round(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3) * 10) / 10;
    } catch { return null; }
  }

  private async freeDiskGb(): Promise<number | null> {
    try {
      const s: any = await (fs.promises as any).statfs(process.cwd());
      return Math.round(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3) * 10) / 10;
    } catch {
      return null;
    }
  }
}
