process.env.KOVA_AI_DIR = require('path').join(require('os').tmpdir(), `kova-test-${process.pid}-${Date.now()}`);
jest.mock('child_process', () => ({ execFile: jest.fn((_c: any, _a: any, _o: any, cb: any) => cb(new Error('none'))) }));
import { BadRequestException, ConflictException } from '@nestjs/common';
import { KovaSetupService, PullProgress } from '../../../src/modules/ai-chat/kova-setup.service';

const cfg = (o: Record<string, string>) => ({ get: (k: string) => o[k] }) as any;
const ON = { LOCAL_AI_ENABLED: 'true' };
const enc = new TextEncoder();
const stream = (lines: any[], opts: { hang?: boolean } = {}) => new ReadableStream({
  start(c) { for (const l of lines) c.enqueue(enc.encode(JSON.stringify(l) + '\n')); if (!opts.hang) c.close(); },
});
const route = (pull: () => Response | Promise<Response>, tags: any = { models: [] }) => jest.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
  const u = String(url);
  if (u.endsWith('/api/pull')) return pull();
  if (u.endsWith('/api/tags')) return { ok: true, json: async () => tags } as any;
  if (init?.signal?.aborted) throw new Error('aborted');
  return { ok: true, json: async () => ({}) } as any;
});
const settle = () => new Promise((r) => setTimeout(r, 30));
const GOOD = [
  { status: 'pulling manifest' },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 250 },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 1000 },
  { status: 'pulling bbb', digest: 'sha256:bbb', total: 1000, completed: 500 },
  { status: 'verifying sha256 digest' }, { status: 'writing manifest' }, { status: 'success' },
];

describe('Kova AI model download (ES-1187 phase 2)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('adds layers up and the percent never goes backwards when a new layer appears', () => {
    const p = new PullProgress();
    p.feed({ status: 'pulling', digest: 'a', total: 100, completed: 100 });
    expect(p.totals().percent).toBe(99);
    p.feed({ status: 'pulling', digest: 'b', total: 900, completed: 0 });
    expect(p.totals().percent).toBe(99);
    p.feed({ status: 'success' });
    expect(p.totals().percent).toBe(100);
    const q = new PullProgress();
    expect(q.totals().percent).toBeNull();
    q.feed({ status: 'pulling', digest: 'a', total: 200, completed: 50 });
    expect(q.totals()).toEqual({ total: 200, completed: 50, percent: 25 });
    q.feed({ error: 'disk full' });
    expect(q.error).toBe('disk full');
    q.feed(null); q.feed('x');
  });

  it('refuses when local AI is off, the model is not approved, or the engine is not running', async () => {
    await expect(new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'false' })).startPull('ann')).rejects.toThrow(/switched off/);
    await expect(new KovaSetupService(cfg({ ...ON, LOCAL_AI_MODEL: 'evil/model:latest' })).startPull('ann')).rejects.toThrow(/approved list/);
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(new KovaSetupService(cfg(ON)).startPull('ann')).rejects.toThrow(/not running/);
  });

  it('refuses when the model is already there', async () => {
    route(() => new Response(stream(GOOD)), { models: [{ name: 'qwen2.5:3b' }] });
    await expect(new KovaSetupService(cfg(ON)).startPull('ann')).rejects.toThrow(/already downloaded/);
  });

  it('refuses when there is not enough disk space', async () => {
    route(() => new Response(stream(GOOD)));
    const fsp = require('fs').promises;
    jest.spyOn(fsp, 'statfs').mockResolvedValue({ bavail: 1, bsize: 1024 ** 3 });
    await expect(new KovaSetupService(cfg(ON)).startPull('ann')).rejects.toThrow(/Not enough free disk/);
  });

  it('downloads: running, then done with 100 percent, and it only pulls the approved name', async () => {
    const spy = route(() => new Response(stream(GOOD)));
    const svc = new KovaSetupService(cfg(ON));
    const first = await svc.startPull('ann');
    expect(first).toMatchObject({ state: 'running', model: 'qwen2.5:3b', startedBy: 'ann' });
    await settle();
    expect(svc.pullJob()).toMatchObject({ state: 'done', percent: 100, error: null, totalBytes: 2000 });
    const call = spy.mock.calls.find((c) => String(c[0]).endsWith('/api/pull'))!;
    expect(JSON.parse((call[1] as any).body)).toEqual({ model: 'qwen2.5:3b', stream: true });
  });

  it('only one download at a time', async () => {
    route(() => new Response(stream([{ status: 'pulling manifest' }], { hang: true })));
    const svc = new KovaSetupService(cfg(ON));
    await svc.startPull('ann');
    await expect(svc.startPull('bob')).rejects.toBeInstanceOf(ConflictException);
    svc.cancelPull('ann');
  });

  it('an error from the engine fails the job with its reason', async () => {
    route(() => new Response(stream([{ status: 'pulling manifest' }, { error: 'pull model manifest: file does not exist' }])));
    const svc = new KovaSetupService(cfg(ON));
    await svc.startPull('ann');
    await settle();
    expect(svc.pullJob()).toMatchObject({ state: 'failed', error: 'pull model manifest: file does not exist' });
  });

  it('a download that ends without the engine confirming it is a failure, not a success', async () => {
    route(() => new Response(stream([{ status: 'pulling aaa', digest: 'a', total: 10, completed: 5 }])));
    const svc = new KovaSetupService(cfg(ON));
    await svc.startPull('ann');
    await settle();
    expect(svc.pullJob().state).toBe('failed');
    expect(svc.pullJob().error).toMatch(/before the engine confirmed/);
  });

  it('a dead connection fails with a reason and can be started again', async () => {
    let n = 0;
    route(() => { n++; if (n === 1) throw new Error('socket hang up'); return new Response(stream(GOOD)); });
    const svc = new KovaSetupService(cfg(ON));
    await svc.startPull('ann');
    await settle();
    expect(svc.pullJob()).toMatchObject({ state: 'failed', error: 'socket hang up' });
    await svc.startPull('ann');
    await settle();
    expect(svc.pullJob().state).toBe('done');
  });

  it('cancel stops a running download; cancel with nothing running is refused', async () => {
    route(() => new Response(stream([{ status: 'pulling manifest' }], { hang: true })));
    const svc = new KovaSetupService(cfg(ON));
    expect(() => svc.cancelPull('ann')).toThrow(BadRequestException);
    await svc.startPull('ann');
    expect(svc.cancelPull('ann').state).toBe('cancelled');
    await settle();
    expect(svc.pullJob().state).toBe('cancelled');
  });

  it('the setup status carries the job so a reloaded window still shows the progress', async () => {
    route(() => new Response(stream([{ status: 'pulling aaa', digest: 'a', total: 100, completed: 40 }], { hang: true })));
    const svc = new KovaSetupService(cfg(ON));
    await svc.startPull('ann');
    await settle();
    const s = await svc.status();
    expect(s.pull).toMatchObject({ state: 'running', percent: 40, startedBy: 'ann' });
    svc.cancelPull('ann');
  });
});
