import { execFileSync, execSync } from 'child_process';
import { validateSync } from 'class-validator';
import * as fs from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

let mockAddresses = ['127.0.0.1'];
jest.mock('../../../src/modules/staff-app/staff-app-files', () => ({
  ...jest.requireActual('../../../src/modules/staff-app/staff-app-files'),
  officeAddresses: () => mockAddresses,
}));

import { CertificateRequestDto } from '../../../src/modules/staff-app/staff-certificate.controller';
import { staffCertificateNotice } from '../../../src/modules/staff-app/staff-certificate-notice';
import { StaffCertificateService } from '../../../src/modules/staff-app/staff-certificate.service';
import { StaffHttpsService } from '../../../src/modules/staff-app/staff-https.service';

/** Throwaway master and signing, with the commands of docs/server-certificate.md (Fibe-Society-Calculator). Real keys are never used. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-cert-'));
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });

function master(name: string) {
  fs.writeFileSync(path.join(root, `${name}.cnf`), `[req]\nprompt=no\ndistinguished_name=n\nx509_extensions=m\n[n]\nO=Test\nCN=${name}\n[m]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n`);
  openssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', `${name}.key`);
  openssl('req', '-x509', '-new', '-key', `${name}.key`, '-sha256', '-days', '3650', '-config', `${name}.cnf`, '-out', `${name}.crt`);
}
function signIt(csr: string, { ip = '127.0.0.1', id = 'fibe-test-01', by = 'kova', days = '730' } = {}): string {
  fs.writeFileSync(path.join(root, 'in.csr'), csr);
  fs.writeFileSync(path.join(root, 'sign.cnf'), `[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\nsubjectAltName=IP:${ip},DNS:${id}\n`);
  openssl('x509', '-req', '-in', 'in.csr', '-CA', `${by}.crt`, '-CAkey', `${by}.key`, '-sha256', '-days', days, '-extfile', 'sign.cnf', '-extensions', 'server', '-out', 'out.crt');
  return fs.readFileSync(path.join(root, 'out.crt'), 'utf8');
}

let n = 0;
function server(extra: Record<string, unknown> = {}) {
  const dir = path.join(root, `server${++n}`);
  const settings: Record<string, unknown> = { STAFF_APP_CERT_FILE: path.join(dir, 'server.crt'), STAFF_APP_KEY_FILE: path.join(dir, 'server.key'), ...extra };
  const config: any = { get: (k: string, d?: unknown) => settings[k] ?? d };
  const phone = new StaffHttpsService(config, { start: jest.fn(), stop: jest.fn() } as any);
  const svc = new StaffCertificateService(config, phone);
  for (const s of [phone, svc]) for (const m of ['log', 'error'] as const) jest.spyOn((s as any).logger, m).mockImplementation(() => undefined);
  return { dir, settings, phone, svc, file: (f: string) => path.join(dir, f), read: (f: string) => fs.readFileSync(path.join(dir, f), 'utf8') };
}

const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});
const connect = (port: number, ca: string) => new Promise<number>((resolve, reject) => {
  https.get({ host: '127.0.0.1', port, ca, agent: false }, (r) => { r.resume(); resolve(r.statusCode!); }).on('error', reject);
});

describe('staff phone certificate (ES-1246)', () => {
  beforeAll(() => { master('kova'); master('stranger'); }, 60_000);
  beforeEach(() => { mockAddresses = ['127.0.0.1']; });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('makes a request that openssl accepts, with the fingerprint Kova sees', () => {
    const s = server();
    const { request } = s.svc.createRequest('Société & Sons "A"', 'fibe-test-01');
    fs.writeFileSync(path.join(root, 'check.csr'), request!.csr);
    const text = openssl('req', '-in', 'check.csr', '-noout', '-verify', '-subject', '-text');
    expect(text).toMatch(/CN\s*=\s*fibe-test-01/);
    expect(text).toMatch(/ecdsa-with-SHA256/);
    expect(text).toMatch(/prime256v1/);
    const kova = execSync('openssl req -in check.csr -noout -pubkey | openssl pkey -pubin -outform DER | openssl sha256', { cwd: root, encoding: 'utf8' });
    expect(kova).toContain(request!.fingerprint);
  });

  it('never returns the private key', async () => {
    const s = server();
    const made = s.svc.createRequest('Test', 'fibe-test-01');
    const installed = await s.svc.install(signIt(made.request!.csr));
    for (const answer of [made, installed, s.svc.status()]) expect(JSON.stringify(answer)).not.toMatch(/PRIVATE KEY/);
    expect(s.read('server.key')).toMatch(/BEGIN PRIVATE KEY/);
  });

  (process.platform === 'win32' ? it : it.skip)('locks the key file to the service account and administrators', () => {
    const s = server();
    s.svc.createRequest('Test', 'fibe-test-01');
    const acl = execFileSync('powershell', ['-NoProfile', '-Command',
      `(Get-Acl -LiteralPath '${s.file('server.key')}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value + ' ' + $_.IsInherited }`], { encoding: 'utf8' });
    const me = execFileSync(path.join(process.env.SystemRoot!, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[\d-]+/)![0];
    expect(acl.trim().split(/\r?\n/).sort()).toEqual([`S-1-5-18 False`, `S-1-5-32-544 False`, `${me} False`].sort());
  });

  it('opens the phone port on install: the app trusts it, and refuses a home-made certificate', async () => {
    const port = await freePort();
    const s = server({ STAFF_APP_HTTPS_ENABLED: 'true', STAFF_APP_HTTPS_PORT: port });
    expect(await s.phone.start((_q, r) => r.end('ok'))).toBe(false); // no certificate yet
    const made = s.svc.createRequest('Test', 'fibe-test-01');
    expect(await s.svc.install(signIt(made.request!.csr))).toMatchObject({ listening: true, certificate: { addressMatches: true, daysLeft: 729 } });
    const kova = fs.readFileSync(path.join(root, 'kova.crt'), 'utf8');
    expect(await connect(port, kova)).toBe(200);
    await expect(connect(port, fs.readFileSync(path.join(root, 'stranger.crt'), 'utf8'))).rejects.toThrow(/certificate/i);
    await s.phone.beforeApplicationShutdown();
  });

  it('refuses a wrong certificate with a clear reason and installs nothing', async () => {
    const s = server();
    const csr = s.svc.createRequest('Test', 'fibe-test-01').request!.csr;
    const other = server().svc.createRequest('Other', 'fibe-test-01').request!.csr;
    await expect(s.svc.install('hello')).rejects.toThrow(/not a certificate/);
    await expect(s.svc.install(signIt(other))).rejects.toThrow(/does not belong to the key/);
    await expect(s.svc.install(signIt(csr, { id: 'fibe-test-02' }))).rejects.toThrow(/not for server ID fibe-test-01/);
    await expect(s.svc.install(signIt(csr, { id: '*.example' }))).rejects.toThrow(/not for server ID/);
    await expect(s.svc.install(signIt(csr, { ip: '192.168.9.9' }))).rejects.toThrow(/another address/);
    const good = signIt(csr);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 731 * 86_400_000);
    await expect(s.svc.install(good)).rejects.toThrow(/ended on/);
    later.mockRestore();
    fs.writeFileSync(path.join(root, 'home.cnf'), '[req]\ndistinguished_name=n\n[n]\n');
    openssl('req', '-x509', '-new', '-key', s.file('server.key'), '-sha256', '-days', '9', '-config', 'home.cnf', '-subj', '/CN=x', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:fibe-test-01', '-out', 'home.crt');
    await expect(s.svc.install(fs.readFileSync(path.join(root, 'home.crt'), 'utf8'))).rejects.toThrow(/not signed by Kova/);
    expect(fs.existsSync(s.file('server.crt'))).toBe(false);
  });

  it('renews with the same request, also for a new address', async () => {
    const s = server();
    const csr = s.svc.createRequest('Test', 'fibe-test-01').request!.csr;
    await s.svc.install(signIt(csr));
    const key = s.read('server.key');
    mockAddresses = ['192.168.1.20'];
    expect(s.svc.status().certificate!.addressMatches).toBe(false);
    await s.svc.install(signIt(csr, { ip: '192.168.1.20' }));
    expect(s.svc.status().certificate!.addressMatches).toBe(true);
    expect(s.read('server.key')).toBe(key);
  });

  it('keeps the old key working until the certificate of a replacement key is installed', async () => {
    const s = server();
    await s.svc.install(signIt(s.svc.createRequest('Test', 'fibe-test-01').request!.csr));
    const key = s.read('server.key');
    expect(() => s.svc.createRequest('Test', 'fibe-test-02')).toThrow(/already has a key/);
    const made = s.svc.createRequest('Test', 'fibe-test-02', true);
    expect(made).toMatchObject({ replacing: true, request: { serverId: 'fibe-test-02' } });
    expect(s.read('server.key')).toBe(key);
    const after = await s.svc.install(signIt(made.request!.csr, { id: 'fibe-test-02' }));
    expect(after).toMatchObject({ replacing: false, request: { serverId: 'fibe-test-02' } });
    expect(s.read('server.key')).not.toBe(key);
    expect(fs.readdirSync(s.dir).sort()).toEqual(['server.crt', 'server.csr', 'server.json', 'server.key']);
  });

  it('warns administrators from 60 days before the end, and when phones cannot connect', async () => {
    const s = server({ STAFF_APP_HTTPS_ENABLED: 'true' });
    const get = (k: string) => s.settings[k];
    const at = (days: number) => staffCertificateNotice(get, Date.now() + days * 86_400_000);
    expect(at(0)[0]).toMatchObject({ severity: 'error', title: expect.stringMatching(/no certificate/) });
    await s.svc.install(signIt(s.svc.createRequest('Test', 'fibe-test-01').request!.csr));
    await s.phone.beforeApplicationShutdown();
    expect(at(0)).toEqual([]);
    expect(at(668)).toEqual([]);
    expect(at(670)[0]).toMatchObject({ severity: 'warning', title: expect.stringMatching(/ends in 59 days/) });
    expect(at(731)[0]).toMatchObject({ severity: 'error', title: expect.stringMatching(/has ended/) });
    mockAddresses = ['192.168.1.20'];
    expect(at(0)[0]).toMatchObject({ severity: 'error', title: expect.stringMatching(/address has changed/) });
    expect(staffCertificateNotice(() => undefined)).toEqual([]); // phone connection off
  });

  it.each([['fibe-example-01', 0], ['Fibe', 1], ['a b', 1], ['-abc', 1], ['../x', 1], ['ab', 1]])('server ID %s has %i problems', (serverId, problems) => {
    expect(validateSync(Object.assign(new CertificateRequestDto(), { society: 'Test', serverId }))).toHaveLength(problems);
  });
});
