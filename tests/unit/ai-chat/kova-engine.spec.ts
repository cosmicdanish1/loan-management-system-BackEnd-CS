const TMP = require('path').join(require('os').tmpdir(), `kova-engine-${process.pid}-${Date.now()}`);
process.env.KOVA_AI_DIR = TMP;
jest.mock('child_process', () => ({ execFile: jest.fn(), spawn: jest.fn() }));
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { join } from 'path';
import { execFile, spawn } from 'child_process';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { KovaEngineService, OLLAMA_ZIP_SHA256, OLLAMA_ZIP_URL, OLLAMA_VERSION, engineEnv } from '../../../src/modules/ai-chat/kova-engine.service';
import { KovaLocalConfig } from '../../../src/modules/ai-chat/kova-local-config';

const cfg = (o: Record<string, string> = {}) => ({ get: (k: string) => o[k] }) as any;
const BYTES = Buffer.from('pretend this is the engine zip'.repeat(200));
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');

class TestEngine extends KovaEngineService {
  sha = SHA;
  win = true;
  protected zipUrl() { return 'https://example.test/ollama.zip'; }
  protected expectedSha() { return this.sha; }
  supported() { return this.win; }
}

let up = false;
const body = (chunks: Buffer[], hang = false) => new Response(new ReadableStream({ start(c) { for (const k of chunks) c.enqueue(new Uint8Array(k)); if (!hang) c.close(); } }), { headers: { 'content-length': String(chunks.reduce((n, k) => n + k.length, 0)) } });
const wire = (zip: () => Response) => {
  jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => {
    const u = String(url);
    if (u.endsWith('/api/version')) { if (!up) throw new Error('ECONNREFUSED'); return { ok: true, json: async () => ({ version: 'x' }) } as any; }
    return zip();
  });
  (execFile as unknown as jest.Mock).mockImplementation((_c: any, _a: any, o: any, cb: any) => { fs.mkdirSync(o.env.KOVA_DEST, { recursive: true }); fs.writeFileSync(join(o.env.KOVA_DEST, 'ollama.exe'), 'x'); cb(null, ''); });
  (spawn as unknown as jest.Mock).mockImplementation(() => { up = true; return Object.assign(new EventEmitter(), { kill: jest.fn() }); });
};
const settle = async (svc?: { job(): { state: string } }) => { await new Promise((r) => setTimeout(r, 80)); for (let i = 0; svc && i < 150 && svc.job().state === 'running'; i++) await new Promise((r) => setTimeout(r, 20)); };

describe('Kova AI engine install (ES-1187 phase 3)', () => {
  beforeEach(() => { up = false; (execFile as unknown as jest.Mock).mockReset(); (spawn as unknown as jest.Mock).mockReset(); fs.rmSync(TMP, { recursive: true, force: true }); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('the download address and checksum are fixed to one official release', () => {
    expect(OLLAMA_ZIP_URL).toBe(`https://github.com/ollama/ollama/releases/download/${OLLAMA_VERSION}/ollama-windows-amd64.zip`);
    expect(OLLAMA_ZIP_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('starts the engine with the settings that matter', () => {
    const e = engineEnv('http://127.0.0.1:11434', 'D:/models', { PATH: 'p' });
    expect(e).toMatchObject({ OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_MODELS: 'D:/models', OLLAMA_KEEP_ALIVE: '24h', OLLAMA_CONTEXT_LENGTH: '8192', OLLAMA_NUM_PARALLEL: '1', PATH: 'p' });
    expect(engineEnv('not a url', 'm').OLLAMA_HOST).toBe('127.0.0.1:11434');
  });

  it('installs: downloads, checks, unpacks, starts, then switches the local AI on for good', async () => {
    wire(() => body([BYTES.subarray(0, 3000), BYTES.subarray(3000)]));
    const svc = new TestEngine(cfg());
    expect((await svc.startInstall('ann')).state).toBe('running');
    await settle(svc);
    expect(svc.job()).toMatchObject({ state: 'done', percent: 100, error: null, startedBy: 'ann' });
    expect(svc.installed()).toBe(true);
    expect(fs.existsSync(join(TMP, 'download', 'ollama-windows-amd64.zip'))).toBe(false); // the zip is removed
    const settings = new KovaLocalConfig(cfg(), TMP);
    expect(settings.enabled()).toBe(true);
    expect(settings.managed()).toBe(true);
    const call = (spawn as unknown as jest.Mock).mock.calls[0];
    expect(call[1]).toEqual(['serve']);
    expect(call[2].env.OLLAMA_CONTEXT_LENGTH).toBe('8192');
  });

  it('a file that does not match the checksum is deleted and the install fails', async () => {
    wire(() => body([BYTES]));
    const svc = new TestEngine(cfg());
    svc.sha = 'f'.repeat(64);
    await svc.startInstall('ann');
    await settle(svc);
    expect(svc.job().state).toBe('failed');
    expect(svc.job().error).toMatch(/does not match the published checksum/);
    expect(svc.installed()).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(new KovaLocalConfig(cfg(), TMP).managed()).toBe(false);
  });


  it('offline: installs from a zip on a USB stick, with the same checksum, and leaves the original untouched', async () => {
    wire(() => { throw new Error('the network must not be used'); });
    const usb = join(TMP, 'usb'); fs.mkdirSync(usb, { recursive: true });
    fs.writeFileSync(join(usb, 'ollama-windows-amd64.zip'), BYTES);
    const svc = new TestEngine(cfg());
    expect(svc.findLocalZip(usb)).toMatchObject({ problem: null, size: BYTES.length });
    expect(svc.findLocalZip(`"${join(usb, 'ollama-windows-amd64.zip')}"`).problem).toBeNull(); // the zip file itself, quotes tolerated
    expect(svc.findLocalZip(join(TMP, 'none')).problem).toMatch(/not found/);
    fs.mkdirSync(join(TMP, 'empty'), { recursive: true });
    expect(svc.findLocalZip(join(TMP, 'empty')).problem).toMatch(/is not in that folder/);
    await svc.startInstall('ann', usb);
    await settle(svc);
    expect(svc.job()).toMatchObject({ state: 'done', percent: 100, error: null });
    expect(svc.installed()).toBe(true);
    expect(fs.readFileSync(join(usb, 'ollama-windows-amd64.zip'))).toEqual(BYTES);
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('example.test'), expect.anything());
  });

  it('offline: a wrong or damaged zip fails with the checksum message and the stick is not changed', async () => {
    wire(() => body([BYTES]));
    const usb = join(TMP, 'usb'); fs.mkdirSync(usb, { recursive: true });
    fs.writeFileSync(join(usb, 'ollama-windows-amd64.zip'), Buffer.from('not the real engine'));
    const svc = new TestEngine(cfg());
    await svc.startInstall('ann', usb);
    await settle(svc);
    expect(svc.job().state).toBe('failed');
    expect(svc.job().error).toMatch(/does not match the published checksum.*original on the stick was not changed/);
    expect(fs.existsSync(join(usb, 'ollama-windows-amd64.zip'))).toBe(true);
    expect(svc.installed()).toBe(false);
    await expect(svc.startInstall('ann', join(TMP, 'none'))).rejects.toThrow(/not found/);
  });

  it('refuses: not Windows, an engine already running, an install already running', async () => {
    wire(() => body([BYTES], true));
    const svc = new TestEngine(cfg());
    svc.win = false;
    await expect(svc.startInstall('ann')).rejects.toThrow(/Windows servers only/);
    svc.win = true;
    up = true;
    await expect(svc.startInstall('ann')).rejects.toThrow(/already running on this server/);
    up = false;
    await svc.startInstall('ann');
    await expect(svc.startInstall('bob')).rejects.toBeInstanceOf(ConflictException);
    svc.cancelInstall('ann');
  });

  it('refuses when there is not enough disk space', async () => {
    wire(() => body([BYTES]));
    jest.spyOn(fs as any, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 1024 ** 3 });
    await expect(new TestEngine(cfg()).startInstall('ann')).rejects.toThrow(/Not enough free disk space/);
  });

  it('a server error or a dead connection fails with a reason; cancel works and stops cleanly', async () => {
    wire(() => new Response('no', { status: 404 }));
    const svc = new TestEngine(cfg());
    await svc.startInstall('ann');
    await settle(svc);
    expect(svc.job()).toMatchObject({ state: 'failed', error: 'the download server answered 404' });
    jest.restoreAllMocks();
    wire(() => body([BYTES], true));
    await svc.startInstall('ann');
    expect(() => new TestEngine(cfg()).cancelInstall('x')).toThrow(BadRequestException);
    expect(svc.cancelInstall('ann').state).toBe('cancelled');
    await settle(svc);
    expect(svc.job().state).toBe('cancelled');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('unpacking that does not produce the engine is a failure', async () => {
    wire(() => body([BYTES]));
    (execFile as unknown as jest.Mock).mockImplementation((_c: any, _a: any, _o: any, cb: any) => cb(null, ''));
    const svc = new TestEngine(cfg());
    await svc.startInstall('ann');
    await settle(svc);
    expect(svc.job()).toMatchObject({ state: 'failed', error: 'unpacking finished but ollama.exe was not found' });
  });

  it('at backend start an engine installed by the setup is started again; an engine of the owner is never touched', async () => {
    wire(() => body([BYTES]));
    fs.mkdirSync(join(TMP, 'engine'), { recursive: true });
    fs.writeFileSync(join(TMP, 'engine', 'ollama.exe'), 'x');
    await new TestEngine(cfg()).onModuleInit(); // not managed
    expect(spawn).not.toHaveBeenCalled();
    new KovaLocalConfig(cfg(), TMP).save({ managed: true });
    up = true;
    await new TestEngine(cfg()).onModuleInit(); // already running
    expect(spawn).not.toHaveBeenCalled();
    up = false;
    const svc = new TestEngine(cfg());
    await svc.onModuleInit();
    expect(spawn).toHaveBeenCalledTimes(1);
    svc.onModuleDestroy();
  });

  it('the settings file wins over .env, and a missing file changes nothing', () => {
    const c = new KovaLocalConfig(cfg({ LOCAL_AI_ENABLED: 'false', LOCAL_AI_MODEL: 'qwen2.5:1.5b' }), TMP);
    expect(c.enabled()).toBe(false);
    expect(c.model()).toBe('qwen2.5:1.5b');
    expect(c.baseUrl()).toBe('http://127.0.0.1:11434');
    c.save({ enabled: true, model: 'qwen2.5:3b' });
    expect(c.enabled()).toBe(true);
    expect(c.model()).toBe('qwen2.5:3b');
    expect(new KovaLocalConfig(cfg({ LOCAL_AI_URL: 'http://10.0.0.5:11434/' }), TMP).chatUrl()).toBe('http://10.0.0.5:11434/v1/chat/completions');
  });
});
