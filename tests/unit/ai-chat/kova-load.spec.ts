const TMP = require('path').join(require('os').tmpdir(), `kova-load-${process.pid}-${Date.now()}`);
process.env.KOVA_AI_DIR = TMP;
import * as fs from 'fs';
import { HttpException } from '@nestjs/common';
import { KovaLoadService } from '../../../src/modules/ai-chat/kova-load.service';
import { KovaLocalConfig, DEFAULT_LOAD } from '../../../src/modules/ai-chat/kova-local-config';

const cfg = (o: Record<string, string> = { LOCAL_AI_ENABLED: 'true' }) => ({ get: (k: string) => o[k] }) as any;
const make = () => { const agent = { warmUp: jest.fn() } as any; const svc = new KovaLoadService(cfg(), agent); jest.spyOn(svc, 'unloadModel').mockResolvedValue(); return { svc, agent }; };
const feed = (svc: KovaLoadService, cpu: number, fromSec: number, toSec: number, t0 = 1_000_000) => { for (let s = fromSec; s <= toSec; s += 5) svc.record(cpu, t0 + s * 1000); };
const code = async (p: Promise<unknown>) => { try { await p; return 200; } catch (e) { return (e as HttpException).getStatus(); } };

describe('Kova AI load control (ES-1209)', () => {
  beforeEach(() => fs.rmSync(TMP, { recursive: true, force: true }));
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('settings: defaults, clamping of silly values, and the file wins', () => {
    const c = new KovaLocalConfig(cfg());
    expect(c.load()).toEqual(DEFAULT_LOAD);
    c.save({ load: { slowCpu: 5, offMins: 9999, concurrent: 99, mode: 'weird' as any, queueMax: 'x' as any } });
    expect(c.load()).toMatchObject({ slowCpu: 30, offMins: 60, concurrent: 4, mode: 'smart', queueMax: 20 });
  });

  it('smart: busy only after the CPU stays above the limit long enough, and calm again at once', () => {
    const { svc } = make();
    feed(svc, 80, 0, 15);
    expect(svc.getState()).toBe('normal'); // 15 s < 20 s
    feed(svc, 80, 20, 25);
    expect(svc.getState()).toBe('busy');
    feed(svc, 40, 30, 30);
    expect(svc.getState()).toBe('normal');
  });

  it('auto-off after the long overload, unloads the model, and comes back by itself after a calm minute', () => {
    const { svc, agent } = make();
    feed(svc, 95, 0, 175);
    expect(svc.getState()).toBe('busy');
    feed(svc, 95, 180, 185);
    expect(svc.getState()).toBe('auto_off');
    expect(svc.unloadModel).toHaveBeenCalled();
    expect(svc.status().state).toBe('auto_off');
    feed(svc, 70, 190, 300); // above the resume line (60): stays off
    expect(svc.getState()).toBe('auto_off');
    feed(svc, 40, 305, 360);
    expect(svc.getState()).toBe('auto_off'); // calm for 55 s only
    feed(svc, 40, 365, 370);
    expect(svc.getState()).toBe('normal');
    expect(agent.warmUp).toHaveBeenCalled();
  });

  it('mode off never slows or switches off; low slows at once', () => {
    const { svc } = make();
    svc.saveLoad({ mode: 'off' }, 'ann');
    feed(svc, 99, 0, 600);
    expect(svc.getState()).toBe('normal');
    svc.saveLoad({ mode: 'low' }, 'ann');
    feed(svc, 80, 700, 700);
    expect(svc.getState()).toBe('busy');
  });

  it('the line: one at a time, in order; the same person cannot queue twice; hourly limit; full line', async () => {
    const { svc } = make();
    svc.saveLoad({ queueMax: 2, perUserPerHour: 2 }, 'ann');
    let release!: () => void;
    const first = svc.run(1, () => new Promise<string>((r) => { release = () => r('one'); }));
    const second = svc.run(2, async () => 'two');
    expect(svc.status().queue).toEqual({ waiting: 1, running: 1 });
    expect(svc.positionOf(2)).toBe(1);
    expect(await code(svc.run(2, async () => 'x'))).toBe(429); // already in line
    const third = svc.run(3, async () => 'three');
    expect(await code(svc.run(4, async () => 'x'))).toBe(503); // line is full (2 waiting)
    release();
    expect(await first).toBe('one');
    expect(await second).toBe('two');
    expect(await third).toBe('three');
    await svc.run(1, async () => 'again');
    expect(await code(svc.run(1, async () => 'x'))).toBe(429); // 3rd question in an hour
  });

  it('while busy a question waits, runs when the server is calm, and gives up after the longest wait', async () => {
    jest.useFakeTimers();
    try {
      const { svc } = make();
      svc.saveLoad({ mode: 'low', maxWaitSecs: 30 }, 'ann');
      svc.record(80, 1_000_000);
      expect(svc.getState()).toBe('busy');
      const waiting = svc.run(1, async () => 'ok');
      const gaveUp = svc.run(2, async () => 'never');
      svc.record(30, 1_005_000);
      expect(await waiting).toBe('ok');
      svc.record(80, 1_010_000);
      const late = svc.run(3, async () => 'x').catch((e) => (e as HttpException).getStatus());
      await jest.advanceTimersByTimeAsync(31000);
      expect(await late).toBe(503);
      void gaveUp.catch(() => undefined);
    } finally { jest.useRealTimers(); }
  });

  it('master switch: off refuses and frees the model; on warms it up; the choice is kept in the settings file', async () => {
    const { svc, agent } = make();
    await svc.setEnabled(false, 'ann');
    expect(await code(svc.run(1, async () => 'x'))).toBe(503);
    expect(svc.status()).toMatchObject({ enabled: false, state: 'off' });
    expect(svc.unloadModel).toHaveBeenCalled();
    const cloud = jest.fn(async () => 'cloud answer');
    expect(await code(svc.guard(1, cloud))).toBe(503); // switched off on purpose: not even a cloud provider answers
    expect(cloud).not.toHaveBeenCalled();
    await svc.setEnabled(true, 'ann');
    expect(agent.warmUp).toHaveBeenCalled();
    expect(await svc.run(1, async () => 'back')).toBe('back');
    expect(new KovaLocalConfig(cfg({}), TMP).enabled()).toBe(true);
  });

  it('an install that never used the local AI (cloud only, no settings file) is not "switched off": the cloud chat still works', async () => {
    const svc = new KovaLoadService(cfg({}), { warmUp: jest.fn() } as any);
    expect(svc.cfg.switchedOff()).toBe(false);
    await expect(svc.guard(1, async () => 'cloud answer')).resolves.toBe('cloud answer');
  });

  it('status gives numbers the screen needs, and the graph is thinned', () => {
    const { svc } = make();
    feed(svc, 38, 0, 600);
    const s = svc.status();
    expect(s.cpu.server).toBe(38);
    expect(s.history.length).toBeLessThan(40);
    expect(s.memory.totalGb).toBeGreaterThan(0);
    expect(s.settings.mode).toBe('smart');
  });
});

describe('Kova AI memory limit', () => {
  beforeEach(() => fs.rmSync(TMP, { recursive: true, force: true }));
  const tags = (sizeGb: number) => jest.spyOn(global, 'fetch' as any).mockResolvedValue({ json: async () => ({ models: [{ name: 'qwen2.5:3b', size: sizeGb * 1024 ** 3 }] }) } as any);
  afterEach(() => jest.restoreAllMocks());

  it('default 10 GB: the 3B model (1.9 GB file) is allowed, a model that needs more is refused with a plain message', async () => {
    const { svc } = make();
    tags(1.9);
    expect(svc.cfg.load().memoryLimitGb).toBe(10);
    expect(await svc.modelNeedGb()).toBe(3.3);
    expect(await svc.run(1, async () => 'ok')).toBe('ok');
    const big = make().svc;
    tags(9);
    await big.modelNeedGb();
    expect(await code(big.run(1, async () => 'x'))).toBe(503);
    await expect(big.run(2, async () => 'x')).rejects.toThrow(/needs about 12\.5 GB.*10 GB allowed/);
  });

  it('a higher limit lets the big model run; a lower one blocks the small model; silly values are clamped', async () => {
    const { svc } = make();
    tags(9);
    await svc.modelNeedGb();
    svc.saveLoad({ memoryLimitGb: 16 }, 'ann');
    expect(await svc.run(1, async () => 'big ok')).toBe('big ok');
    tags(1.9); (svc as any).fit = null;
    await svc.modelNeedGb();
    svc.saveLoad({ memoryLimitGb: 2 }, 'ann');
    expect(await code(svc.run(2, async () => 'x'))).toBe(503);
    expect(svc.saveLoad({ memoryLimitGb: 99999 }, 'ann').memoryLimitGb).toBe(512);
  });

  it('when the engine cannot be reached the limit does not block (setup messages explain it); status shows limit and need', async () => {
    const { svc } = make();
    jest.spyOn(global, 'fetch' as any).mockRejectedValue(new Error('down'));
    expect(await svc.run(1, async () => 'ok')).toBe('ok');
    expect(svc.status().memory).toMatchObject({ limitGb: 10, needGb: null });
  });
});

describe('Kova AI tiles survive a backend restart', () => {
  beforeEach(() => fs.rmSync(TMP, { recursive: true, force: true }));
  const file = () => require('path').join(TMP, 'load-stats.json');

  it('answers are saved, and a new service shows the same questions today and response times', async () => {
    const a = make().svc;
    await a.run(1, async () => { await new Promise((r) => setTimeout(r, 30)); return 'x'; });
    await a.run(2, async () => 'y');
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toMatchObject({ asked: 2 });
    const b = make().svc; // the backend restarted
    expect(b.status().askedToday).toBe(0);
    b.restoreStats();
    const s = b.status();
    expect(s.askedToday).toBe(2);
    expect(s.responseMs.max).toBeGreaterThanOrEqual(25);
  });

  it('a file from another day, a broken file, or no file starts from zero without an error', () => {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ day: 'Mon Jan 01 2001', asked: 9, answers: [{ at: 1, ms: 5 }] }));
    const a = make().svc; a.restoreStats();
    expect(a.status().askedToday).toBe(0);
    fs.writeFileSync(file(), '{not json');
    const b = make().svc; b.restoreStats();
    expect(b.status().askedToday).toBe(0);
    fs.rmSync(file());
    expect(() => make().svc.restoreStats()).not.toThrow();
  });

  it('only answers from the last hour feed the slow-answers check; silly values are ignored', () => {
    const now = Date.now();
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ day: new Date(now).toDateString(), asked: 3, answers: [{ at: now - 7200000, ms: 90000 }, { at: now - 60000, ms: 4000 }, { at: 'x', ms: 'y' }] }));
    const svc = make().svc; svc.restoreStats(now);
    expect((svc as any).answers).toHaveLength(1);
    expect(svc.status().askedToday).toBe(3);
  });
});
