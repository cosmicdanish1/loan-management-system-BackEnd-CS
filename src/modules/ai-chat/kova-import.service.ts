import { BadRequestException, ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import { AlertBridge } from '../alerts/alert-bridge';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { join, resolve } from 'path';
import { KovaLocalConfig, kovaAiDir } from './kova-local-config';
import { KovaAgentService } from './tools/kova-agent.service';

/**
 * Offline model import (ES-1187, phase 4). For a server with no internet: on any PC with internet run `ollama pull qwen2.5:3b`, copy its
 * models folder (manifests + blobs) to a USB stick, and import it here. Only the approved model's files are copied, every file is checked
 * against the SHA-256 in its own name while it is copied, and the manifest is written last, so a half copy never looks installed.
 */
export interface KovaImportScan {
  ok: boolean;
  folder: string | null;
  model: string;
  files: number;
  totalBytes: number;
  problems: string[];
}
export interface KovaImportJob {
  state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
  percent: number | null;
  completedBytes: number;
  totalBytes: number;
  message: string;
  error: string | null;
  startedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}
const idle = (): KovaImportJob => ({ state: 'idle', percent: null, completedBytes: 0, totalBytes: 0, message: '', error: null, startedBy: null, startedAt: null, finishedAt: null });
const DIGEST = /^sha256:([0-9a-f]{64})$/;

/** `qwen2.5:3b` -> manifests/registry.ollama.ai/library/qwen2.5/3b */
export const manifestPathOf = (model: string): string[] | null => {
  const m = /^([a-z0-9][a-z0-9._-]*):([a-z0-9][a-z0-9._-]*)$/i.exec(model);
  return m ? ['manifests', 'registry.ollama.ai', 'library', m[1]!, m[2]!] : null;
};

@Injectable()
export class KovaImportService {
  private readonly logger = new Logger(KovaImportService.name);
  private readonly cfg: KovaLocalConfig;
  private current: KovaImportJob = idle();
  private abort: AbortController | null = null;

  constructor(config: ConfigService, @Optional() private readonly agent?: KovaAgentService) {
    this.cfg = new KovaLocalConfig(config);
  }

  job(): KovaImportJob { return { ...this.current }; }

  /** Where the engine reads its models: the setup's own folder when it installed the engine, else the engine's default. */
  protected targetDir(): string {
    if (this.cfg.managed()) return join(kovaAiDir(), 'models');
    return process.env.OLLAMA_MODELS || join(os.homedir(), '.ollama', 'models');
  }

  /** The folder the person gives can be the models folder itself, or hold `models` or `.ollama/models`. */
  private findRoot(folder: string, rel: string[]): string | null {
    const base = resolve(folder);
    for (const c of [base, join(base, 'models'), join(base, '.ollama', 'models')]) {
      if (fs.existsSync(join(c, ...rel))) return c;
    }
    return null;
  }

  scan(folderIn: string): KovaImportScan {
    const model = this.cfg.model();
    const out: KovaImportScan = { ok: false, folder: null, model, files: 0, totalBytes: 0, problems: [] };
    const rel = manifestPathOf(model);
    if (!rel) { out.problems.push(`The model name ${model} is not valid.`); return out; }
    const folder = String(folderIn ?? '').trim().replace(/^"+|"+$/g, '');
    if (!folder) { out.problems.push('Type the folder that holds the copied models.'); return out; }
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) { out.problems.push('That folder was not found on this server.'); return out; }
    const root = this.findRoot(folder, rel);
    if (!root) { out.problems.push(`This folder does not hold ${model}. Copy the "models" folder of a PC where "ollama pull ${model}" was run.`); return out; }
    out.folder = root;
    try {
      const mf = join(root, ...rel);
      if (fs.lstatSync(mf).isSymbolicLink()) throw new Error('the manifest is a link');
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      const digests: string[] = [m?.config?.digest, ...(Array.isArray(m?.layers) ? m.layers.map((l: any) => l?.digest) : [])];
      const seen = new Set<string>();
      for (const d of digests) {
        const hit = DIGEST.exec(String(d ?? ''));
        if (!hit) { out.problems.push('The manifest is damaged (a file reference is not valid).'); continue; }
        if (seen.has(hit[1]!)) continue;
        seen.add(hit[1]!);
        const p = join(root, 'blobs', `sha256-${hit[1]}`);
        try {
          const st = fs.lstatSync(p);
          if (st.isSymbolicLink() || !st.isFile()) throw new Error('not a file');
          out.files++; out.totalBytes += st.size;
        } catch { out.problems.push(`A model file is missing: sha256-${hit[1]!.slice(0, 12)}…`); }
      }
    } catch (e: any) { out.problems.push(`The model manifest cannot be read: ${e?.message || e}`); }
    out.ok = out.problems.length === 0 && out.files > 0;
    return out;
  }

  async start(username: string, folder: string): Promise<KovaImportJob> {
    if (this.current.state === 'running') throw new ConflictException('An import is already running.');
    const s = this.scan(folder);
    if (!s.ok || !s.folder) throw new BadRequestException(s.problems[0] || 'The folder cannot be imported.');
    const target = this.targetDir();
    const free = this.freeGb(target);
    const needGb = Math.ceil((s.totalBytes * 1.1) / 1024 ** 3);
    if (free !== null && free < needGb) throw new BadRequestException(`Not enough free disk space: ${free} GB free, about ${needGb} GB needed.`);
    this.abort = new AbortController();
    this.current = { ...idle(), state: 'running', totalBytes: s.totalBytes, message: 'Starting…', startedBy: username, startedAt: new Date().toISOString() };
    this.logger.log(`Kova AI: ${username} started importing ${s.model} from a local folder (${s.files} files)`);
    void this.run(s, target, this.abort);
    return this.job();
  }

  cancel(username: string): KovaImportJob {
    if (this.current.state !== 'running' || !this.abort) throw new BadRequestException('No import is running.');
    this.logger.log(`Kova AI: ${username} cancelled the model import`);
    this.current = { ...this.current, state: 'cancelled', message: 'Cancelled.', finishedAt: new Date().toISOString() };
    this.abort.abort();
    return this.job();
  }

  private live(a: AbortController): boolean { return this.abort === a && this.current.state === 'running'; }

  private async run(s: KovaImportScan, target: string, abort: AbortController): Promise<void> {
    const rel = manifestPathOf(s.model)!;
    const root = s.folder!;
    try {
      fs.mkdirSync(join(target, 'blobs'), { recursive: true });
      const m = JSON.parse(fs.readFileSync(join(root, ...rel), 'utf8'));
      const hashes = [...new Set<string>([m.config?.digest, ...m.layers.map((l: any) => l.digest)].map((d) => DIGEST.exec(String(d))![1]!))];
      let done = 0;
      for (const h of hashes) {
        const dest = join(target, 'blobs', `sha256-${h}`);
        const size = fs.statSync(join(root, 'blobs', `sha256-${h}`)).size;
        if (fs.existsSync(dest) && fs.statSync(dest).size === size) { done += size; continue; } // already there from an earlier try
        const tmp = `${dest}.part`;
        await this.copyChecked(join(root, 'blobs', `sha256-${h}`), tmp, h, abort, (n) => {
          if (!this.live(abort)) return;
          this.current = { ...this.current, completedBytes: done + n, percent: Math.min(99, Math.floor(((done + n) / s.totalBytes) * 100)), message: 'Copying the model…' };
        });
        fs.renameSync(tmp, dest);
        done += size;
      }
      if (!this.live(abort)) return;
      const mdest = join(target, ...rel);
      fs.mkdirSync(join(mdest, '..'), { recursive: true });
      fs.copyFileSync(join(root, ...rel), mdest); // last: only now does the engine see the model
      this.current = { ...this.current, state: 'done', percent: 100, completedBytes: s.totalBytes, message: 'The model is imported.', finishedAt: new Date().toISOString() };
      this.logger.log(`Kova AI: ${s.model} imported`);
      try { AlertBridge.get()?.aiJob({ what: 'model import', ok: true, by: (this.current as any).startedBy }); } catch { /* ignore */ }
      void this.agent?.warmUp();
    } catch (e: any) {
      if (!this.live(abort)) return;
      this.current = { ...this.current, state: 'failed', error: String(e?.message || e), message: 'The import stopped.', finishedAt: new Date().toISOString() };
      this.logger.warn(`Kova AI: the model import failed: ${e?.message || e}`);
      { const why = String(e?.message || e); try { AlertBridge.get()?.aiJob({ what: 'model import', ok: false, by: (this.current as any).startedBy, detail: why }); } catch { /* ignore */ } }
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  private copyChecked(src: string, tmp: string, expected: string, abort: AbortController, onBytes: (n: number) => void): Promise<void> {
    return new Promise((resolveP, reject) => {
      const hash = crypto.createHash('sha256');
      const rs = fs.createReadStream(src);
      const ws = fs.createWriteStream(tmp);
      let n = 0;
      const fail = (e: Error) => { rs.destroy(); ws.destroy(); try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } reject(e); };
      abort.signal.addEventListener('abort', () => fail(new Error('cancelled')), { once: true });
      rs.on('data', (c) => { hash.update(c); n += c.length; onBytes(n); });
      rs.on('error', fail);
      ws.on('error', fail);
      ws.on('finish', () => {
        if (hash.digest('hex') !== expected) return fail(new Error(`a copied file does not match its checksum (sha256-${expected.slice(0, 12)}…); the copy on the USB stick is damaged`));
        resolveP();
      });
      rs.pipe(ws);
    });
  }

  private freeGb(dir: string): number | null {
    try {
      let d = dir;
      while (!fs.existsSync(d)) { const up = join(d, '..'); if (up === d) break; d = up; }
      const st: any = (fs as any).statfsSync(d);
      return Math.round(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3) * 10) / 10;
    } catch { return null; }
  }
}
