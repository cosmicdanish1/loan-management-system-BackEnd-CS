import * as multicastDns from 'multicast-dns';
import { EventEmitter } from 'events';

let mockAddresses = ['192.168.1.10'];
jest.mock('../../../src/modules/staff-app/staff-app-files', () => ({
  ...jest.requireActual('../../../src/modules/staff-app/staff-app-files'),
  officeAddresses: () => mockAddresses,
}));
jest.mock('multicast-dns', () => jest.fn());

import { StaffAnnouncerService, answerTo, recordsOf } from '../../../src/modules/staff-app/staff-announcer.service';
import { StaffHelloController } from '../../../src/modules/staff-app/staff-hello.controller';

const what = { serverId: 'fibe-test-01', address: '192.168.1.10', port: 3443 };
const cert: any = { subjectAltName: 'IP Address:192.168.1.10, DNS:fibe-test-01', checkIP: (ip: string) => (ip === '192.168.1.10' ? ip : undefined) };

/** Stands in for the network: remembers what was sent. */
class Net extends EventEmitter {
  sent: any[] = [];
  respond = jest.fn((r: any, to?: any, cb?: () => void) => { this.sent.push({ ...r, to }); cb?.(); });
  destroy = jest.fn((cb?: () => void) => cb?.());
}
let nets: Net[];
const announcer = (settings: Record<string, unknown>) => {
  const svc = new StaffAnnouncerService({ get: (k: string) => settings[k] } as any);
  const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
  jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
  return { svc, warn };
};
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('staff server announcement (ES-1247)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockAddresses = ['172.20.0.1', '192.168.1.10'];
    nets = [];
    (multicastDns as unknown as jest.Mock).mockReset().mockImplementation(() => { const n = new Net(); nets.push(n); return n; });
  });
  afterEach(() => jest.useRealTimers());

  it.each([
    [{}, false], [{ NODE_ENV: 'development' }, false], [{ NODE_ENV: 'production' }, true], [{ NODE_ENV: 'production', STAFF_APP_ANNOUNCE: '' }, true],
    [{ NODE_ENV: 'production', STAFF_APP_ANNOUNCE: 'false' }, false], [{ NODE_ENV: 'development', STAFF_APP_ANNOUNCE: 'true' }, true],
  ])('with %j announces: %s', async (settings, expected) => {
    const { svc } = announcer(settings);
    svc.start(3443, cert);
    await settle();
    expect(nets.length > 0).toBe(expected);
    await svc.stop();
  });

  it('announces twice, only the address in the certificate, and says goodbye when it stops', async () => {
    const { svc } = announcer({ STAFF_APP_ANNOUNCE: 'true' });
    svc.start(3443, cert);
    await settle();
    expect(multicastDns).toHaveBeenCalledWith({ interface: '192.168.1.10', bind: '0.0.0.0' });
    nets[0].emit('ready');
    jest.advanceTimersByTime(1000);
    expect(nets[0].sent).toHaveLength(2);
    expect(nets[0].sent[0].answers).toEqual(recordsOf(what));
    await svc.stop();
    expect(nets[0].sent[2].answers.every((r: any) => r.ttl === 0)).toBe(true);
    expect(nets[0].destroy).toHaveBeenCalled();
    jest.advanceTimersByTime(300_000);
    await settle();
    expect(nets).toHaveLength(1);
  });

  it('waits for the network, follows a lost address, and logs the reason once', async () => {
    const { svc, warn } = announcer({ STAFF_APP_ANNOUNCE: 'true' });
    mockAddresses = [];
    svc.start(3443, cert);
    await settle();
    jest.advanceTimersByTime(180_000);
    await settle();
    expect(nets).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    mockAddresses = ['192.168.1.10'];
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(nets).toHaveLength(1);
    mockAddresses = ['192.168.1.99'];
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(nets[0].destroy).toHaveBeenCalled();
    await svc.stop();
  });

  it('survives a network error', async () => {
    const { svc, warn } = announcer({ STAFF_APP_ANNOUNCE: 'true' });
    svc.start(3443, cert);
    await settle();
    nets[0].emit('error', new Error('EADDRINUSE'));
    await settle();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EADDRINUSE'));
    await svc.stop();
  });

  it('answers questions about this service only, to the port that asked', async () => {
    expect(answerTo([{ name: '_printer._tcp.local', type: 'PTR' }], what)).toBeNull();
    const a = answerTo([{ name: '_Fibe-Loan._tcp.local', type: 'PTR' }], what)!;
    expect(a.answers).toHaveLength(1);
    expect(a.additionals.map((r) => r.type).sort()).toEqual(['A', 'SRV', 'TXT']);
    const { svc } = announcer({ STAFF_APP_ANNOUNCE: 'true' });
    svc.start(3443, cert);
    await settle();
    const questions = [{ name: '_fibe-loan._tcp.local', type: 'PTR' }];
    nets[0].emit('query', { id: 7, questions }, { address: '192.168.1.50', port: 40000 });
    nets[0].emit('query', { id: 0, questions }, { address: '192.168.1.51', port: 5353 });
    expect(nets[0].sent[0]).toMatchObject({ id: 7, to: { address: '192.168.1.50', port: 40000 } });
    expect(nets[0].sent[1].to).toBeUndefined();
    await svc.stop();
  });

  it('gives away only the server ID, address and port', () => {
    const text = JSON.stringify(recordsOf(what)).replace(/fibe-test-01|_fibe-loan\._tcp|192\.168\.1\.10|3443/g, '');
    expect(text).not.toMatch(/version|society|windows|node|user|postgres/i);
  });
});

describe('hello page (ES-1247)', () => {
  const page = (query: () => Promise<any>) => new StaffHelloController({ query } as any, { serverId: 'fibe-test-01' } as any, { appLockMinutes: async () => 60 } as any);

  it('answers exactly five values', async () => {
    expect(await page(async () => [{ name: ' Test Society ' }]).hello()).toEqual({
      serverId: 'fibe-test-01', societyName: 'Test Society', interfaceVersion: 1, oldestAppVersion: '1.0.0', appLockMinutes: 60,
    });
  });

  it('still identifies the server when the database is away', async () => {
    const c = page(async () => { throw new Error('ECONNREFUSED'); });
    jest.spyOn((c as any).logger, 'warn').mockImplementation(() => undefined);
    expect(await c.hello()).toMatchObject({ serverId: 'fibe-test-01', societyName: null });
  });
});
