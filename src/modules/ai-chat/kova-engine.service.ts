import { BadRequestException, ConflictException, Injectable, Logger, Optional, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AlertBridge } from '../alerts/alert-bridge';
import { KovaAgentService } from './tools/kova-agent.service';
import { execFile, spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import { KovaLocalConfig, kovaAiDir } from './kova-local-config';

/**
 * Kova AI engine install (ES-1187, phase 3). The backend downloads the AI engine (Ollama, Windows zip), checks it, unpacks it into its own
 * folder, starts it and keeps it running. Administrator only, from a fixed official address and a fixed checksum, never from the browser.
 * The engine runs on the backend computer; nothing is installed on staff PCs.
 */
export const OLLAMA_VERSION = 'v0.40.24';
export const OLLAMA_ZIP_URL = `https://github.com/ollama/ollama/releases/download/${OLLAMA_VERSION}/ollama-windows-amd64.zip`;
/** From the release's own sha256sum.txt for this version. A different file is deleted and the install fails. */
export const OLLAMA_ZIP_SHA256 = 'facd06d85ff7375a14e8f32a0b32295357a8325500090b7768ab3d3b05dbda7d';
const ZIP_BYTES = 1_784_363_396;
const NEED_FREE_GB = 9; // the zip, its unpacked files, and room for the model
const STALL_MS = 120000;

export type KovaEngineJobState = 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
export interface KovaEngineJob {
  state: KovaEngineJobState;
  phase: 'downloading' | 'checking' | 'unpacking' | 'starting' | null;
  percent: number | null;
  completedBytes: number;
  totalBytes: number;
  message: string;
  error: string | null;
  startedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}
const idle = (): KovaEngineJob => ({ state: 'idle', phase: null, percent: null, completedBytes: 0, totalBytes: 0, message: '', error: null, startedBy: null, startedAt: null, finishedAt: null });

/** The settings the engine is started with: keep the model loaded, a context that fits the tool list, one request at a time. */
export function engineEnv(baseUrl: string, modelsDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let host = '127.0.0.1:11434';
  try { const u = new URL(baseUrl); host = `${u.hostname}:${u.port || '11434'}`; } catch { /* keep the default */ }
  return { ...base, OLLAMA_HOST: host, OLLAMA_MODELS: modelsDir, OLLAMA_KEEP_ALIVE: '24h', OLLAMA_CONTEXT_LENGTH: '8192', OLLAMA_NUM_PARALLEL: '1', OLLAMA_MAX_LOADED_MODELS: '1' };
}

@Injectable()
export class KovaEngineService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KovaEngineService.name);
  private readonly cfg: KovaLocalConfig;
  private current: KovaEngineJob = idle();
  private abort: AbortController | null = null;
  private child: ChildProcess | null = null;
  private stopping = false;
  private restarts: number[] = [];

  constructor(config: ConfigService, @Optional() private readonly agent?: KovaAgentService) {
    this.cfg = new KovaLocalConfig(config);
  }

  // Test seams: the fixed address, checksum and folders.
  protected zipUrl(): string { return OLLAMA_ZIP_URL; }
  protected expectedSha(): string { return OLLAMA_ZIP_SHA256; }
  protected dir(): string { return kovaAiDir(); }
  protected exe(): string { return join(this.dir(), 'engine', 'ollama.exe'); }
  protected modelsDir(): string { return join(this.dir(), 'models'); }

  job(): KovaEngineJob { return { ...this.current }; }
  installed(): boolean { return fs.existsSync(this.exe()); }
  supported(): boolean { return process.platform === 'win32'; }

  /** At startup: an engine this setup installed is started again (a backend restart or a server reboot stops it). */
  async onModuleInit(): Promise<void> {
    if (!this.supported() || !this.cfg.managed() || !this.installed()) return;
    if (await this.reachable()) return;
    this.logger.log('Kova AI: starting the AI engine installed by the setup');
    try { await this.start(); void this.agent?.warmUp(); } catch (e: any) { this.logger.warn(`Kova AI: the engine did not start: ${e?.message || e}`); }
  }

  onModuleDestroy(): void {
    this.stopping = true;
    try { this.child?.kill(); } catch { /* already gone */ }
  }

  async reachable(): Promise<boolean> {
    try { const r = await fetch(`${this.cfg.baseUrl()}/api/version`, { signal: AbortSignal.timeout(2000) }); return r.ok; } catch { return false; }
  }

  /** The zip a person copied to a folder or USB stick: the folder holding ollama-windows-amd64.zip, or the zip file itself. */
  findLocalZip(folderIn: string): { file: string | null; size: number; problem: string | null } {
    const p = String(folderIn ?? '').trim().replace(/^"+|"+$/g, '');
    if (!p) return { file: null, size: 0, problem: 'Type the folder that holds ollama-windows-amd64.zip.' };
    if (!fs.existsSync(p)) return { file: null, size: 0, problem: 'That folder or file was not found on this server.' };
    const file = fs.statSync(p).isDirectory() ? join(p, 'ollama-windows-amd64.zip') : p;
    if (!fs.existsSync(file)) return { file: null, size: 0, problem: 'ollama-windows-amd64.zip is not in that folder.' };
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return { file: null, size: 0, problem: 'That is not a plain file.' };
    return { file, size: st.size, problem: null };
  }

  async startInstall(username: string, folder?: string): Promise<KovaEngineJob> {
    if (!this.supported()) throw new BadRequestException('The one-button engine install works on Windows servers only. Use the manual steps.');
    if (this.current.state === 'running') throw new ConflictException('The engine install is already running.');
    if (await this.reachable()) throw new BadRequestException('An AI engine is already running on this server, so nothing needs to be installed.');
    let local: string | null = null;
    if (folder !== undefined && String(folder).trim() !== '') {
      const z = this.findLocalZip(folder);
      if (!z.file) throw new BadRequestException(z.problem || 'The zip was not found.');
      local = z.file;
    }
    const free = this.freeGb(this.dir());
    if (free !== null && free < NEED_FREE_GB) throw new BadRequestException(`Not enough free disk space: ${free} GB free, about ${NEED_FREE_GB} GB needed.`);
    this.abort = new AbortController();
    this.current = { ...idle(), state: 'running', phase: 'downloading', totalBytes: ZIP_BYTES, message: 'Starting…', startedBy: username, startedAt: new Date().toISOString() };
    this.logger.log(`Kova AI: ${username} started the engine install (Ollama ${OLLAMA_VERSION}) ${local ? 'from a local file' : 'from github.com/ollama/ollama'}`);
    void this.run(this.abort, local);
    return this.job();
  }

  cancelInstall(username: string): KovaEngineJob {
    if (this.current.state !== 'running' || !this.abort) throw new BadRequestException('No install is running.');
    this.logger.log(`Kova AI: ${username} cancelled the engine install`);
    this.current = { ...this.current, state: 'cancelled', message: 'Cancelled.', finishedAt: new Date().toISOString() };
    this.abort.abort();
    return this.job();
  }

  private live(abort: AbortController): boolean { return this.abort === abort && this.current.state === 'running'; }
  private set(abort: AbortController, patch: Partial<KovaEngineJob>): void { if (this.live(abort)) this.current = { ...this.current, ...patch }; }

  private async run(abort: AbortController, local: string | null = null): Promise<void> {
    const zip = join(this.dir(), 'download', 'ollama-windows-amd64.zip');
    try {
      fs.mkdirSync(join(this.dir(), 'download'), { recursive: true });
      fs.mkdirSync(this.modelsDir(), { recursive: true });
      await this.download(zip, abort, local);
      this.set(abort, { phase: 'checking', percent: 100, message: 'Checking the download…' });
      if (!this.live(abort)) return;
      await this.unpack(zip);
      if (!this.live(abort)) return;
      this.set(abort, { phase: 'starting', message: 'Starting the AI engine…' });
      await this.start();
      this.cfg.save({ enabled: true, managed: true });
      this.set(abort, { state: 'done', phase: null, percent: 100, message: 'The AI engine is installed and running.', finishedAt: new Date().toISOString() });
      this.logger.log('Kova AI: the AI engine is installed and running');
      try { AlertBridge.get()?.aiJob({ what: 'engine install', ok: true, by: (this.current as any).startedBy }); } catch { /* ignore */ }
    } catch (e: any) {
      if (!this.live(abort)) return; // cancelled by the administrator
      const why = String(e?.cause?.message || e?.message || e);
      this.current = { ...this.current, state: 'failed', error: why, message: 'The install stopped.', finishedAt: new Date().toISOString() };
      this.logger.warn(`Kova AI: the engine install failed: ${why}`);
      try { AlertBridge.get()?.aiJob({ what: 'engine install', ok: false, by: (this.current as any).startedBy, detail: why }); } catch { /* ignore */ }
    } finally {
      try { fs.rmSync(zip, { force: true }); } catch { /* best effort */ }
      if (this.abort === abort) this.abort = null;
    }
  }

  private async download(file: string, abort: AbortController, local: string | null = null): Promise<void> {
    let stall: NodeJS.Timeout | undefined;
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => abort.abort(new Error('no data for 2 minutes')), STALL_MS); };
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(file);
    try {
      arm();
      let total = ZIP_BYTES;
      let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> };
      if (local) {
        // the same checked path as a download: the file is read, hashed and copied; the original is never changed
        total = fs.statSync(local).size;
        const it = fs.createReadStream(local)[Symbol.asyncIterator]();
        reader = { read: async () => { if (abort.signal.aborted) throw new Error('cancelled'); const n = await it.next(); return n.done ? { done: true } : { done: false, value: n.value as Uint8Array }; } };
      } else {
        const res = await fetch(this.zipUrl(), { signal: abort.signal });
        if (!res.ok || !res.body) throw new Error(`the download server answered ${res.status}`);
        total = Number(res.headers.get('content-length')) || ZIP_BYTES;
        reader = res.body.getReader();
      }
      let done = 0;
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end || !value) break;
        arm();
        hash.update(value);
        if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
        done += value.length;
        this.set(abort, { percent: Math.min(99, Math.floor((done / total) * 100)), completedBytes: done, totalBytes: total, message: local ? 'Copying and checking the AI engine…' : 'Downloading the AI engine…' });
      }
      await new Promise<void>((resolve, reject) => { out.end((err?: Error | null) => (err ? reject(err) : resolve())); });
    } finally {
      clearTimeout(stall);
      out.destroy();
    }
    const got = hash.digest('hex');
    if (got !== this.expectedSha()) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      throw new Error(local ? 'the file does not match the published checksum for this engine version (the copy was deleted; the original on the stick was not changed). Use the file from the official Ollama release.' : 'the downloaded file does not match the published checksum, so it was deleted (do not use it)');
    }
  }

  private unpack(zip: string): Promise<void> {
    this.current = { ...this.current, phase: 'unpacking', message: 'Unpacking the AI engine (this takes a minute or two)…', percent: null };
    const dest = join(this.dir(), 'engine');
    fs.mkdirSync(dest, { recursive: true });
    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:KOVA_ZIP -DestinationPath $env:KOVA_DEST -Force'],
        { env: { ...process.env, KOVA_ZIP: zip, KOVA_DEST: dest }, timeout: 15 * 60 * 1000, windowsHide: true },
        (err) => {
          if (err) return reject(new Error(`unpacking failed: ${err.message}`));
          if (!fs.existsSync(this.exe())) return reject(new Error('unpacking finished but ollama.exe was not found'));
          resolve();
        },
      );
    });
  }

  /** Starts the engine and waits until it answers. Watches it afterwards: if it stops it is started again (at most 5 times in 10 minutes). */
  async start(): Promise<void> {
    if (!this.installed()) throw new Error('the AI engine is not installed');
    this.stopping = false;
    const child = spawn(this.exe(), ['serve'], { env: engineEnv(this.cfg.baseUrl(), this.modelsDir()), windowsHide: true, stdio: 'ignore' });
    this.child = child;
    // the AI is a guest: the operating system gives the app and the database the CPU first (ES-1209)
    try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: carry on */ }
    child.on('error', (e) => this.logger.warn(`Kova AI: the engine process error: ${e.message}`));
    child.on('exit', (code) => {
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 10 * 60 * 1000);
      if (this.restarts.length >= 5) { this.logger.warn(`Kova AI: the engine stopped (code ${code}) too often; not restarting it again`); try { AlertBridge.get()?.aiEngineDown({ code, gaveUp: true }); } catch { /* ignore */ } return; }
      try { AlertBridge.get()?.aiEngineDown({ code, gaveUp: false }); } catch { /* ignore */ }
      this.restarts.push(now);
      this.logger.warn(`Kova AI: the engine stopped (code ${code}); starting it again`);
      setTimeout(() => { if (!this.stopping) void this.start().catch(() => undefined); }, 3000);
    });
    for (let i = 0; i < 60; i++) {
      if (await this.reachable()) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('the engine was started but did not answer within a minute');
  }

  private freeGb(dir: string): number | null {
    try {
      let d = dir;
      while (!fs.existsSync(d)) { const up = join(d, '..'); if (up === d) break; d = up; }
      const s: any = (fs as any).statfsSync(d);
      return Math.round(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3) * 10) / 10;
    } catch { return null; }
  }
}
