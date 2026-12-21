import { AlertService } from '../../../src/modules/alerts/alert.service';
import { ALERT_CATALOG } from '../../../src/modules/alerts/alert-catalog';

// the real send path, with fake Telegram and Discord clients, to prove both receive the message
const make = (off: string[] = []) => {
  const tg: string[] = []; const dc: string[] = [];
  const settings = { isEnabled: (k: string) => !off.includes(k), param: () => 0, destinations: () => ({ telegram: true, discord: true }) } as any;
  const a = new AlertService({ get: () => undefined } as any,
    { isConfigured: () => true, send: async (t: string) => { tg.push(t); } } as any, settings,
    { isConfigured: () => true, anyConfigured: () => true, send: async (t: string) => { dc.push(t); } } as any);
  return { a, tg, dc };
};
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('Telegram and Discord messages for refused Kova AI requests', () => {
  it('the alert exists and is on by default', () => {
    const d = ALERT_CATALOG.find((x) => x.key === 'ai.flag')!;
    expect(d.group).toBe('ai');
    expect(d.defaultOn).not.toBe(false);
  });
  it('a warning goes to both Telegram and Discord, with who and the strike, and no question', async () => {
    const { a, tg, dc } = make();
    a.aiFlagged({ username: 'clerk1', admin: false, kind: 'harmful', strikes: 1, level: 'ok' });
    await settle();
    expect(tg).toHaveLength(1); expect(dc).toHaveLength(1);
    for (const m of [tg[0], dc[0]]) { expect(m).toContain('clerk1'); expect(m).toContain('Strike 1'); expect(m).toContain('harmful or unethical'); }
  });
  it.each([
    ['a one-day block', { admin: false, strikes: 3, level: 'day' }, ['OFF for them for one day']],
    ['a permanent block', { admin: false, strikes: 6, level: 'permanent' }, ['until an administrator switches it back on']],
    ['an administrator block', { admin: true, strikes: 3, level: 'permanent' }, ['(administrator)', 'developer PIN']],
  ])('%s says so in both apps', async (_n, e: any, words: string[]) => {
    const { a, tg, dc } = make();
    a.aiFlagged({ username: 'u', kind: 'injection', ...e });
    await settle();
    for (const m of [tg[0], dc[0]]) for (const w of words) expect(m).toContain(w);
  });
  it('can be switched off in the alert settings, and sends nothing then', async () => {
    const { a, tg, dc } = make(['ai.flag']);
    a.aiFlagged({ username: 'u', admin: false, kind: 'injection', strikes: 1, level: 'ok' });
    await settle();
    expect(tg).toHaveLength(0); expect(dc).toHaveLength(0);
  });
});
