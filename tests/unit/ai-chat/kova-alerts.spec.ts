import { AlertService } from '../../../src/modules/alerts/alert.service';
import { AlertBridge } from '../../../src/modules/alerts/alert-bridge';
import { ALERT_CATALOG, ALERT_GROUPS } from '../../../src/modules/alerts/alert-catalog';
import { AlertSettingsService } from '../../../src/modules/alerts/alert-settings.service';
import { AlertsSchedulerService } from '../../../src/modules/alerts/alerts-scheduler.service';
import { KovaLoadService } from '../../../src/modules/ai-chat/kova-load.service';

const cfg = (o: Record<string, string> = { LOCAL_AI_ENABLED: 'true' }) => ({ get: (k: string) => o[k] }) as any;

// a real AlertService whose switches come from a map and whose messages are captured
const makeAlerts = (off: string[] = []) => {
  const sent: Array<{ key: string; channel: string; html: string }> = [];
  const settings = { isEnabled: (k: string) => !off.includes(k) && (ALERT_CATALOG.find((a) => a.key === k)?.defaultOn ?? true), param: (k: string) => ALERT_CATALOG.find((a) => a.key === k)?.param?.default ?? 0, destinations: () => ({ telegram: true, discord: true }) } as any;
  const a = new AlertService(cfg({}), { isConfigured: () => true } as any, settings, { isConfigured: () => true, anyConfigured: () => true } as any);
  jest.spyOn(a, 'send').mockImplementation((key: string, channel: any, html: string) => { sent.push({ key, channel, html }); });
  return { a, sent, settings };
};

describe('Kova AI alerts (ES-1240)', () => {
  afterEach(() => { jest.restoreAllMocks(); (AlertBridge as any).instance = undefined; });

  it('catalogue: the AI group exists; 1-6 on by default, 7-10 off by default; slow and answers have limits', () => {
    expect(ALERT_GROUPS.some((g) => g.id === 'ai')).toBe(true);
    const ai = ALERT_CATALOG.filter((a) => a.group === 'ai');
    expect(ai.map((a) => a.key)).toEqual(['ai.paused', 'ai.resumed', 'ai.engine', 'ai.switch', 'ai.flag', 'ai.model', 'ai.job', 'ai.slow', 'ai.turnedaway', 'ai.answers', 'ai.settings']);
    expect(ai.filter((a) => a.defaultOn === false).map((a) => a.key)).toEqual(['ai.slow', 'ai.turnedaway', 'ai.answers', 'ai.settings']);
    expect(ai.find((a) => a.key === 'ai.slow')!.param!.default).toBe(10);
    expect(ai.find((a) => a.key === 'ai.answers')!.param!.default).toBe(60);
  });

  it('settings: an alert marked off by default is off until switched on, others stay on', () => {
    const s = new AlertSettingsService({ query: async () => [] } as any);
    expect(s.isEnabled('ai.paused')).toBe(true);
    expect(s.isEnabled('ai.slow')).toBe(false);
    const row = (k: string) => s.list().groups.find((g) => g.id === 'ai')!.alerts.find((a) => a.key === k)!;
    expect(row('ai.answers').enabled).toBe(false);
    expect(row('ai.job').enabled).toBe(true);
  });

  it('each message says the facts and never contains question text; respects its switch', () => {
    const { a, sent } = makeAlerts(['ai.resumed']);
    a.aiPaused({ cpu: 95, limit: 90, mins: 3 });
    a.aiResumed({ pausedMins: 4 });
    a.aiEngineDown({ code: 1, gaveUp: true });
    a.aiSwitched({ on: false, by: 'ann' });
    a.aiModelRefused({ model: 'qwen2.5:14b', needGb: 12.5, limitGb: 10 });
    a.aiJob({ what: 'model import', ok: false, by: 'ann', detail: 'blob missing' });
    expect(sent.map((x) => x.key)).toEqual(['ai.paused', 'ai.engine', 'ai.switch', 'ai.model', 'ai.job']); // resumed was switched off
    expect(sent[0]!.html).toMatch(/above 90% for 3 min \(now 95%\)/);
    expect(sent[1]!.html).toMatch(/5 times in 10 minutes/);
    expect(sent[2]!.html).toMatch(/OFF/);
    expect(sent[3]!.html).toMatch(/12\.5 GB.*10 GB/);
    expect(sent[4]!.html).toMatch(/failed.*ann|ann.*blob missing/s);
    expect(sent.find((x) => x.key === 'ai.paused')!.channel).toBe('errors');
    expect(sent.find((x) => x.key === 'ai.switch')!.channel).toBe('activity');
    expect(sent.find((x) => x.key === 'ai.job')!.channel).toBe('business');
  });

  it('engine restarts alert once per 30 minutes, the model refusal once per 6 hours', () => {
    const { a, sent } = makeAlerts();
    a.aiEngineDown({ code: 1, gaveUp: false }); a.aiEngineDown({ code: 1, gaveUp: false });
    a.aiModelRefused({ model: 'm', needGb: 11, limitGb: 10 }); a.aiModelRefused({ model: 'm', needGb: 11, limitGb: 10 });
    expect(sent.filter((x) => x.key === 'ai.engine')).toHaveLength(1);
    expect(sent.filter((x) => x.key === 'ai.model')).toHaveLength(1);
  });

  it('off-by-default alerts send nothing until switched on', () => {
    const { a, sent } = makeAlerts();
    a.aiSlowStart({ mins: 10, cpu: 80 }); a.aiSlowEnd({ mins: 12 }); a.aiTurnedAway({ count: 3, mins: 10 });
    a.aiSlowAnswers({ medianSecs: 70, limitSecs: 60 }); a.aiSettingsChanged({ by: 'ann', changes: [{ label: 'Memory limit (GB)', from: 10, to: 16 }] });
    expect(sent).toHaveLength(0);
  });

  it('settings change message lists old and new values', () => {
    const { a, sent, settings } = makeAlerts();
    settings.isEnabled = () => true;
    a.aiSettingsChanged({ by: 'ann', changes: [{ label: 'Memory limit (GB)', from: 10, to: 16 }] });
    expect(sent[0]!.html).toMatch(/Memory limit \(GB\): 10 → 16/);
  });

  it('digest: counters are taken once, and the scheduler line has counts, speeds and tools only', () => {
    const { a } = makeAlerts();
    a.aiNote({ question: 4000 }); a.aiNote({ question: 8000 }); a.aiNote({ question: 20000 }); a.aiNote({ autoOff: true }); a.aiNote({ slowMins: 15 }); a.aiNote({ turnedAway: 2 });
    const ai = a.takeAiStats();
    expect(ai).toMatchObject({ questions: 3, autoOffs: 1, slowMins: 15, turnedAway: 2 });
    expect(a.takeAiStats().questions).toBe(0);
    const sch = new AlertsSchedulerService(a as any, {} as any, cfg({ LOG_FILE_PATH: require('os').tmpdir() }), { isEnabled: () => true, param: () => 8 } as any);
    const txt = sch.aiDigestLines(ai, [{ tool: 'loan_status', n: '12' }]).join('\n');
    expect(txt).toMatch(/3 questions · typical answer 8\.0 s, slowest 20\.0 s/);
    expect(txt).toMatch(/slowed down 15 min · paused itself 1× · 2 turned away/);
    expect(txt).toMatch(/loan_status.*×12/);
    expect(sch.aiDigestLines(a.takeAiStats(), [])).toEqual([]); // AI not used: no section
  });

  describe('wired to the load service', () => {
    const wire = () => {
      const fake = { aiNote: jest.fn(), aiPaused: jest.fn(), aiResumed: jest.fn(), aiSwitched: jest.fn(), aiSlowStart: jest.fn(), aiSlowEnd: jest.fn(), aiTurnedAway: jest.fn(), aiSlowAnswers: jest.fn(), aiSettingsChanged: jest.fn(), aiModelRefused: jest.fn(), aiParam: (k: string) => (k === 'ai.slow' ? 10 : 60) };
      AlertBridge.set(fake as any);
      const svc = new KovaLoadService(cfg(), { warmUp: jest.fn() } as any);
      jest.spyOn(svc, 'unloadModel').mockResolvedValue();
      return { fake, svc };
    };
    const feed = (svc: KovaLoadService, cpu: number, from: number, to: number, t0 = 5_000_000) => { for (let s = from; s <= to; s += 5) svc.record(cpu, t0 + s * 1000); };

    it('auto-off and the return are announced with the numbers', () => {
      const { fake, svc } = wire();
      feed(svc, 95, 0, 185);
      expect(fake.aiPaused).toHaveBeenCalledWith({ cpu: 95, limit: 90, mins: 3 });
      expect(fake.aiNote).toHaveBeenCalledWith({ autoOff: true });
      feed(svc, 40, 190, 260);
      expect(fake.aiResumed).toHaveBeenCalledTimes(1);
      expect(fake.aiResumed.mock.calls[0][0].pausedMins).toBeGreaterThanOrEqual(1);
    });

    it('a slow-down is announced only after 10 minutes, once, and its end is announced with the length', () => {
      const { fake, svc } = wire();
      svc.saveLoad({ mode: 'low' }, 'ann'); fake.aiSettingsChanged.mockClear();
      feed(svc, 80, 0, 590);
      expect(fake.aiSlowStart).not.toHaveBeenCalled();
      feed(svc, 80, 595, 660);
      expect(fake.aiSlowStart).toHaveBeenCalledTimes(1);
      feed(svc, 30, 665, 665);
      expect(fake.aiSlowEnd).toHaveBeenCalledWith({ mins: 11 });
      expect(fake.aiNote).toHaveBeenCalledWith({ slowMins: 11 });
    });

    it('turned-away questions are summed into one message after 10 minutes', async () => {
      jest.useFakeTimers({ now: 5_000_000_000 });
      try {
        const { fake, svc } = wire();
        svc.saveLoad({ mode: 'low', maxWaitSecs: 5 }, 'ann');
        svc.record(80, Date.now());
        const a = svc.run(1, async () => 'x').catch(() => 0), b = svc.run(2, async () => 'x').catch(() => 0);
        await jest.advanceTimersByTimeAsync(6000);
        await Promise.all([a, b]);
        svc.record(80, Date.now() + 590_000);
        expect(fake.aiTurnedAway).not.toHaveBeenCalled();
        svc.record(80, Date.now() + 615_000);
        expect(fake.aiTurnedAway).toHaveBeenCalledWith({ count: 2, mins: 10 });
        expect(fake.aiNote).toHaveBeenCalledWith({ turnedAway: 1 });
      } finally { jest.useRealTimers(); }
    });

    it('slow answers over the hour, a switch and a settings change are reported; counts feed the digest', async () => {
      const { fake, svc } = wire();
      svc.saveLoad({ queueMax: 5, perUserPerHour: 100 }, 'ann');
      expect(fake.aiSettingsChanged).toHaveBeenCalledWith({ by: 'ann', changes: [{ label: 'Questions allowed in the line', from: 20, to: 5 }, { label: 'Questions per person per hour', from: 30, to: 100 }] });
      await svc.setEnabled(false, 'ann'); await svc.setEnabled(false, 'ann'); await svc.setEnabled(true, 'ann');
      expect(fake.aiSwitched.mock.calls).toEqual([[{ on: false, by: 'ann' }], [{ on: true, by: 'ann' }]]); // no message when nothing changed
      jest.useFakeTimers();
      try {
        for (let i = 1; i <= 5; i++) { const p = svc.run(i, () => new Promise<string>((r) => setTimeout(() => r('ok'), 70_000))); await jest.advanceTimersByTimeAsync(71_000); await p; }
      } finally { jest.useRealTimers(); }
      expect(fake.aiNote).toHaveBeenCalledWith({ question: expect.any(Number) });
      svc.record(20, Date.now());
      expect(fake.aiSlowAnswers).toHaveBeenCalledWith({ medianSecs: 70, limitSecs: 60 });
    });
  });
});
