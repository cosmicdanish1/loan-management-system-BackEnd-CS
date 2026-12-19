process.env.KOVA_AI_DIR = require('path').join(require('os').tmpdir(), `kova-test-${process.pid}-${Date.now()}`);
jest.mock('child_process', () => ({ execFile: jest.fn() }));
import { execFile } from 'child_process';
import { KovaSetupService, buildSteps, decideState, parseNvidiaSmi, recommendModel, OLLAMA_DOWNLOAD_URL } from '../../../src/modules/ai-chat/kova-setup.service';

const cfg = (o: Record<string, string>) => ({ get: (k: string) => o[k] }) as any;
const smi = (out: string | null) => (execFile as unknown as jest.Mock).mockImplementation((_c: any, _a: any, _o: any, cb: any) => (out === null ? cb(new Error('no nvidia-smi')) : cb(null, out)));
const answer = (map: Record<string, any>) => jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => {
  const key = Object.keys(map).find((k) => String(url).endsWith(k));
  if (!key || map[key] === null) throw new Error('connect ECONNREFUSED');
  return { ok: true, json: async () => map[key] } as any;
});

describe('Kova AI setup status (ES-1187 phase 1)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('decides the state', () => {
    expect(decideState(false, false, false)).toBe('disabled');
    expect(decideState(true, false, false)).toBe('engine_missing');
    expect(decideState(true, true, false)).toBe('model_missing');
    expect(decideState(true, true, true)).toBe('ready');
  });

  it('recommends the 3B, the 1.5B only for very small servers, and says what to expect', () => {
    expect(recommendModel(16, null).model).toBe('qwen2.5:3b');
    expect(recommendModel(16, null).expectation).toMatch(/2 minutes/);
    expect(recommendModel(16, { memberGb: 4 } as any).reason).toBeDefined();
    expect(recommendModel(16, { memoryGb: 4 }).expectation).toMatch(/second/);
    expect(recommendModel(4, null).model).toBe('qwen2.5:1.5b');
  });

  it('reads nvidia-smi output', () => {
    expect(parseNvidiaSmi('NVIDIA GeForce GTX 1660 Ti, 6144\r\n')).toEqual({ name: 'NVIDIA GeForce GTX 1660 Ti', memoryGb: 6 });
    expect(parseNvidiaSmi('')).toBeNull();
    expect(parseNvidiaSmi('garbage')).toBeNull();
    expect(parseNvidiaSmi('GPU, notanumber')).toBeNull();
  });

  it('gives the right steps: engine and model, model only, or nothing', () => {
    const both = buildSteps('engine_missing', 'qwen2.5:3b');
    expect(both).toHaveLength(3);
    expect(both[0].url).toBe(OLLAMA_DOWNLOAD_URL);
    expect(both[1].command).toBe('ollama pull qwen2.5:3b');
    expect(buildSteps('model_missing', 'qwen2.5:3b').map((s) => s.command ?? s.title)).toEqual(['ollama pull qwen2.5:3b', 'Check again']);
    expect(buildSteps('ready', 'x')).toEqual([]);
    expect(buildSteps('disabled', 'x')).toEqual([]);
  });

  it('engine not running -> engine_missing with all steps', async () => {
    smi(null);
    answer({ '/api/version': null, '/api/tags': null, '/api/ps': null });
    const s = await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true' })).status();
    expect(s.state).toBe('engine_missing');
    expect(s.engine.reachable).toBe(false);
    expect(s.steps).toHaveLength(3);
    expect(s.hardware.gpu).toBeNull();
  });

  it('engine running but the model is not there -> model_missing', async () => {
    smi(null);
    answer({ '/api/version': { version: '0.9.0' }, '/api/tags': { models: [{ name: 'qwen2.5:1.5b' }] }, '/api/ps': { models: [] } });
    const s = await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true', LOCAL_AI_MODEL: 'qwen2.5:3b' })).status();
    expect(s.state).toBe('model_missing');
    expect(s.engine.version).toBe('0.9.0');
    expect(s.model).toEqual({ wanted: 'qwen2.5:3b', installed: false, installedModels: ['qwen2.5:1.5b'] });
    expect(s.steps).toHaveLength(2);
  });

  it('model present -> ready, and says whether it runs on the graphics card', async () => {
    smi('NVIDIA GeForce GTX 1660 Ti, 6144');
    answer({ '/api/version': { version: '0.9.0' }, '/api/tags': { models: [{ name: 'qwen2.5:3b' }] }, '/api/ps': { models: [{ name: 'qwen2.5:3b', size_vram: 1000 }] } });
    const s = await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true' })).status();
    expect(s.state).toBe('ready');
    expect(s.running).toEqual({ loaded: true, onGpu: true });
    expect(s.hardware.gpu).toEqual({ name: 'NVIDIA GeForce GTX 1660 Ti', memoryGb: 6 });
    expect(s.steps).toEqual([]);
  });

  it('loaded on the processor -> onGpu false; not loaded -> null', async () => {
    smi(null);
    answer({ '/api/version': { version: '1' }, '/api/tags': { models: [{ name: 'qwen2.5:3b' }] }, '/api/ps': { models: [{ name: 'qwen2.5:3b', size_vram: 0 }] } });
    expect((await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true' })).status()).running.onGpu).toBe(false);
    jest.restoreAllMocks();
    answer({ '/api/version': { version: '1' }, '/api/tags': { models: [{ name: 'qwen2.5:3b' }] }, '/api/ps': { models: [] } });
    expect((await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true' })).status()).running).toEqual({ loaded: false, onGpu: null });
  });

  it('local AI switched off -> disabled and no steps', async () => {
    smi(null);
    answer({ '/api/version': null, '/api/tags': null, '/api/ps': null });
    const s = await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'false' })).status();
    expect(s.state).toBe('disabled');
    expect(s.steps).toEqual([]);
  });

  it('nothing configured at all -> the setup card is for the local AI; with cloud keys and no local setting -> disabled', async () => {
    smi(null);
    answer({ '/api/version': null, '/api/tags': null, '/api/ps': null });
    expect((await new KovaSetupService(cfg({})).status()).state).toBe('engine_missing');
    expect((await new KovaSetupService(cfg({ GROQ_API_KEY: 'x' })).status()).state).toBe('disabled');
  });

  it('uses the configured engine address', async () => {
    smi(null);
    const spy = answer({ '/api/version': { version: '1' }, '/api/tags': { models: [] }, '/api/ps': { models: [] } });
    await new KovaSetupService(cfg({ LOCAL_AI_ENABLED: 'true', LOCAL_AI_URL: 'http://10.0.0.5:11434/' })).status();
    expect(String(spy.mock.calls[0][0])).toBe('http://10.0.0.5:11434/api/version');
  });
});
