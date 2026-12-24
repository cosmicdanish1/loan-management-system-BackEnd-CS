import { Controller, Get, INestApplication, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { GlobalExceptionFilter } from '../../../src/common/filters/global-exception.filter';
import { StaffHttpsService } from '../../../src/modules/staff-app/staff-https.service';
import { createStaffPortGate } from '../../../src/modules/staff-app/staff-port.gate';

@Controller()
class PagesController {
  @Get('staff-app/hello') hello() { return { page: 'hello' }; }
  @Get('members') members() { return { page: 'members' }; }
  @Post('auth/login') login() { return { page: 'login' }; }
  @Post('auth/change-password') change() { return { page: 'change' }; }
}
@Module({ controllers: [PagesController] })
class TestModule {}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-https-'));
const file = (n: string) => path.join(dir, n);

/** Throwaway certificate made with openssl (Git for Windows has it); CI images have it too. */
function makeCert(name: string, from: string, to: string) {
  fs.writeFileSync(file('ca.cnf'), `[ca]\ndefault_ca=d\n[d]\ndatabase=${file('index.txt').replace(/\\/g, '/')}\nnew_certs_dir=${dir.replace(/\\/g, '/')}\nrand_serial=yes\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n[req]\ndistinguished_name=dn\n[dn]\n`);
  fs.writeFileSync(file('index.txt'), '');
  const run = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  run('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', file(`${name}.key`));
  run('req', '-new', '-config', file('ca.cnf'), '-key', file(`${name}.key`), '-subj', '/CN=test', '-out', file(`${name}.csr`));
  run('ca', '-batch', '-notext', '-selfsign', '-config', file('ca.cnf'), '-keyfile', file(`${name}.key`), '-in', file(`${name}.csr`), '-startdate', from, '-enddate', to, '-out', file(`${name}.crt`));
}

const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});

function call(mod: typeof http | typeof https, port: number, url: string, method = 'GET', headers = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = mod.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false, rejectUnauthorized: false } as any, (res) => {
      let text = '';
      res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text || 'null') }));
    });
    req.on('error', reject).end();
  });
}

const serviceWith = (settings: Record<string, unknown>) => {
  const svc = new StaffHttpsService({ get: (k: string, d?: unknown) => settings[k] ?? d } as any, { start: jest.fn(), stop: jest.fn() } as any);
  const error = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);
  jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
  return { svc, error };
};

describe('staff phone https port (ES-1245)', () => {
  let app: INestApplication;
  let desktopPort: number;
  let phonePort: number;
  let on: Record<string, unknown>;
  let handler: any;

  beforeAll(async () => {
    makeCert('good', '20260101000000Z', '20990101000000Z');
    makeCert('old', '20200101000000Z', '20210101000000Z');
    makeCert('future', '20980101000000Z', '20990101000000Z');
    app = await NestFactory.create(TestModule, { logger: false });
    app.use(createStaffPortGate('api/v1'));
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new GlobalExceptionFilter());
    desktopPort = await freePort();
    phonePort = await freePort();
    await app.listen(desktopPort, '127.0.0.1');
    handler = app.getHttpAdapter().getInstance();
    on = { STAFF_APP_HTTPS_ENABLED: 'true', STAFF_APP_HTTPS_PORT: phonePort, PORT: desktopPort, STAFF_APP_CERT_FILE: file('good.crt'), STAFF_APP_KEY_FILE: file('good.key') };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is off by default', async () => {
    const { svc, error } = serviceWith({});
    expect(await svc.start(handler)).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });

  describe('while the phone port is on', () => {
    let svc: StaffHttpsService;
    beforeAll(async () => {
      svc = serviceWith(on).svc;
      expect(await svc.start(handler)).toBe(true);
    });
    afterAll(() => svc.beforeApplicationShutdown());

    it('answers the staff-app and sign-in pages over https', async () => {
      expect(await call(https, phonePort, '/api/v1/staff-app/hello')).toMatchObject({ status: 200, body: { page: 'hello' } });
      expect(await call(https, phonePort, '/api/v1/auth/login', 'POST')).toMatchObject({ status: 201, body: { page: 'login' } });
    });

    it.each([
      ['GET', '/api/v1/members'],
      ['POST', '/api/v1/auth/change-password'],
      ['GET', '/api/v1/auth/login'],
      ['GET', '/api/v1/staff-app/../members'],
      ['GET', '/api/v1/staff-apps'],
    ])('refuses %s %s on the phone port', async (method, url) => {
      expect((await call(https, phonePort, url, method)).status).toBe(404);
    });

    it('does not speak plain http on the phone port', async () => {
      await expect(call(http, phonePort, '/api/v1/staff-app/hello')).rejects.toThrow();
    });

    it.each(['/api/v1/staff-app/hello', '/API/v1/Staff-App/hello/', '/api/v1/%73taff-app/hello', '//api/v1/staff-app/hello'])(
      'refuses %s on the desktop port, also when a header claims https', async (url) => {
        const r = await call(http, desktopPort, url, 'GET', { 'X-Forwarded-Proto': 'https' });
        expect(r).toMatchObject({ status: 403, body: { code: 'HTTPS_REQUIRED' } });
      });

    it('leaves the desktop pages as they were', async () => {
      expect((await call(http, desktopPort, '/api/v1/members')).status).toBe(200);
      expect((await call(http, desktopPort, '/api/v1/auth/change-password', 'POST')).status).toBe(201);
    });
  });

  it('closes the port when the service stops', async () => {
    const { svc } = serviceWith(on);
    expect(await svc.start(handler)).toBe(true);
    await svc.beforeApplicationShutdown();
    await expect(call(https, phonePort, '/api/v1/staff-app/hello')).rejects.toThrow(/ECONNREFUSED/);
  });

  it.each([
    ['a missing certificate', { STAFF_APP_CERT_FILE: file('none.crt') }, /certificate file is missing/],
    ['a missing key', { STAFF_APP_KEY_FILE: file('none.key') }, /key file is missing/],
    ['an expired certificate', { STAFF_APP_CERT_FILE: file('old.crt'), STAFF_APP_KEY_FILE: file('old.key') }, /expired on/],
    ['a certificate from the future', { STAFF_APP_CERT_FILE: file('future.crt'), STAFF_APP_KEY_FILE: file('future.key') }, /not valid before/],
    ['a key of another certificate', { STAFF_APP_KEY_FILE: file('old.key') }, /does not belong/],
    ['a file that is no certificate', { STAFF_APP_CERT_FILE: file('good.key') }, /cannot be read as a certificate/],
    ['a wrong port number', { STAFF_APP_HTTPS_PORT: 'abc' }, /not a valid port/],
  ])('logs %s and keeps the desktop port running', async (_name, change, reason) => {
    const { svc, error } = serviceWith({ ...on, ...change });
    expect(await svc.start(handler)).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(reason));
    expect((await call(http, desktopPort, '/api/v1/members')).status).toBe(200);
  });

  it('logs a port that is already taken, or is the desktop port, instead of stopping', async () => {
    const taken = net.createServer();
    await new Promise<void>((r) => taken.listen(phonePort, '0.0.0.0', () => r()));
    const a = serviceWith(on);
    expect(await a.svc.start(handler)).toBe(false);
    expect(a.error).toHaveBeenCalledWith(expect.stringContaining('EADDRINUSE'));
    await new Promise((r) => taken.close(r));
    const b = serviceWith({ ...on, STAFF_APP_HTTPS_PORT: desktopPort });
    expect(await b.svc.start(handler)).toBe(false);
    expect(b.error).toHaveBeenCalledWith(expect.stringContaining('same as the desktop port'));
  });
});
