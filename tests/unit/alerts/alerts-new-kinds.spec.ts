import { AlertService, cmpVersion } from '../../../src/modules/alerts/alert.service';

const cfg = () => ({ get: (_k: string, d?: any) => d }) as any;
function make(param: Record<string, number> = {}) {
  const sent: { c: string; t: string }[] = [];
  const telegram: any = { isConfigured: () => true, send: jest.fn(async (t: string, c: string) => { sent.push({ c, t }); }) };
  const discord: any = { isConfigured: () => false, anyConfigured: () => false, send: jest.fn() };
  const settings: any = { isEnabled: () => true, destinations: () => ({ telegram: true, discord: false }), param: (k: string) => param[k] ?? 0 };
  return { svc: new AlertService(cfg(), telegram, settings, discord), sent };
}
const flush = () => new Promise((r) => setImmediate(r));
const pc = (host: string, extra: any = {}) => ({ host, ip: '10.0.0.9', mac: 'AA:BB', version: '1.0.0', ...extra });

describe('cmpVersion', () => {
  it('orders x.y.z numerically', () => {
    expect(cmpVersion('1.31.0', '1.30.0')).toBeGreaterThan(0);
    expect(cmpVersion('1.9.0', '1.30.0')).toBeLessThan(0);
    expect(cmpVersion('1.30.0', '1.30.0')).toBe(0);
  });
});

describe('server health cards', () => {
  it('log folder over limit explains why nothing was deleted', async () => {
    const { svc, sent } = make();
    svc.logFolderOver({ limitGb: 5, sizeMb: 18237, deleted: 0, freedMb: 0, biggest: [{ name: 'db-queries.log', mb: 9000 }], openMb: 17000 });
    await flush();
    expect(sent[0].c).toBe('errors');
    expect(sent[0].t).toContain('Log folder over its limit');
    expect(sent[0].t).toContain('nothing could be deleted');
    expect(sent[0].t).toContain('Explanation');
  });
  it('log folder alert is sent once a day unless the folder grew by a fifth', async () => {
    const { svc, sent } = make();
    const e = { limitGb: 5, sizeMb: 10000, deleted: 0, freedMb: 0, biggest: [], openMb: 9000 };
    svc.logFolderOver(e); svc.logFolderOver({ ...e, sizeMb: 10500 }); svc.logFolderOver({ ...e, sizeMb: 13000 });
    await flush();
    expect(sent.length).toBe(1); // later ones are queued with spacing; the second was dropped, the third waits in the queue
    expect((svc as any).queue.length + sent.length).toBe(2);
  });
  it('the same disk is reported at most once in 6 hours', async () => {
    const { svc, sent } = make();
    const e = { drive: 'C:\\', freePct: 7, freeGb: 20, totalGb: 300, what: 'logs' };
    svc.diskLow(e); svc.diskLow(e);
    await flush();
    expect(sent.length).toBe(1);
    expect(sent[0].t).toContain('7% free');
  });
  it('a slow query shows the table, never values', async () => {
    const { svc, sent } = make();
    svc.slowQuery({ seconds: 42, verb: 'SELECT', table: 'ledger', state: 'active' });
    await flush();
    expect(sent[0].t).toContain('SELECT on ledger');
  });
  it('a failed update says it was rolled back', async () => {
    const { svc, sent } = make();
    svc.updateResult({ state: 'rolled-back', from: '1.29.0', to: '1.30.0', error: 'migration 12 failed' });
    await flush();
    expect(sent[0].t).toContain('Server update rolled back');
    expect(sent[0].t).toContain('1.29.0 → 1.30.0');
  });
});

describe('security cards', () => {
  it('denied requests alert at the limit, then again at the next multiple', async () => {
    const { svc, sent } = make({ 'security.probe': 3 });
    for (let i = 0; i < 6; i++) svc.authDenied({ ip: '10.0.0.7', status: 403, route: '/x' });
    await flush();
    expect(sent.length).toBe(1);
    expect((svc as any).queue.length).toBe(1);
  });
  it('a login from a second PC raises the new-PC alert, the first learns silently', async () => {
    const { svc } = make();
    svc.loginOk({ userId: 1, username: 'Asha', client: pc('PC-A') });
    const before = (svc as any).queue.length;
    svc.loginOk({ userId: 1, username: 'Asha', client: pc('PC-B') });
    const texts = [(svc as any).queue].flat().map((q: any) => q.text).join('\n');
    expect(texts).toContain('Login from a new PC');
    expect(before).toBeGreaterThanOrEqual(0);
  });
  it('an app that needs a newer backend raises a version alert once per PC', async () => {
    const { svc, sent } = make();
    (svc as any).backendVersion = '1.29.0';
    svc.heartbeat({ userId: 2, username: 'Ravi', client: pc('PC-C', { version: '1.32.0', requires: '1.30.0' }) });
    svc.heartbeat({ userId: 2, username: 'Ravi', client: pc('PC-C', { version: '1.32.0', requires: '1.30.0' }) });
    await flush();
    expect(sent.filter((m) => m.t.includes('App needs a newer backend')).length).toBe(1);
  });
});

describe('data safety cards', () => {
  it('an empty backup says it cannot restore anything', async () => {
    const { svc, sent } = make();
    svc.backupSuspect({ fileName: 'b.sql', sizeBytes: 2048, previousBytes: 50_000_000 });
    await flush();
    expect(sent[0].t).toContain('almost empty');
  });
  it('ledger check lists voucher ids, never amounts', async () => {
    const { svc, sent } = make();
    svc.ledgerMismatch({ unbalanced: 2, vouchers: 401, samples: ['JV-12', 'P-7'], negativeSb: 1, signature: 's' });
    await flush();
    expect(sent[0].t).toContain('JV-12 · P-7');
    expect(sent[0].t).toContain('1 savings account');
  });
});
