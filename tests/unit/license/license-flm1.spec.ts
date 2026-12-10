import * as crypto from 'crypto';

// FLM1 keys (ES-1056 flexible duration, ES-1057 per-license grace, ES-1058 server binding),
// the status rules and the license guard (ES-914).
const DAY = 86_400_000;
process.env.LICENSE_LEGACY_UNTIL = '2999-12-31';

const lib = require('../../../license-key-lib');
const pair = () => crypto.generateKeyPairSync('ed25519');
const useKey = (kp: crypto.KeyObject) => { process.env.LICENSE_PUBLIC_KEY = (kp.export({ type: 'spki', format: 'pem' }) as string).replace(/\n/g, '\\n'); };
const inDays = (n: number) => new Date(Date.now() + n * DAY);

function load() {
  let LicenseService: any;
  jest.isolateModules(() => {
    LicenseService = require('../../../src/modules/license/license.service').LicenseService;
  });
  const qb: any = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}), getOne: jest.fn() };
  const repo: any = {
    createQueryBuilder: jest.fn().mockReturnValue(qb), findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((x) => ({ ...x })), save: jest.fn(async (x) => x), find: jest.fn().mockResolvedValue([]), query: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({}),
  };
  repo.manager = { transaction: async (fn: any) => fn({ getRepository: () => repo }) };
  return { svc: new LicenseService(repo), repo, qb };
}
const { getServerId } = require('../../../src/modules/license/server-id');
const sign = (kp: crypto.KeyObject, o: any = {}) =>
  lib.signKeyV3(kp, { customerCode: 'ACME', expiryDate: inDays(100), issuedDate: new Date(), graceDays: 30, typeCode: 'A', serverId: null, ...o });

describe('FLM1 key (ES-1056)', () => {
  afterEach(() => { delete process.env.LICENSE_PUBLIC_KEY; });

  it.each([[7], [300], [1825]])('a key valid for %i days activates and shows the exact expiry', async (days) => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc } = load();
    const r = await svc.activate({ key: sign(kp.privateKey, { expiryDate: inDays(days) }) });
    expect(r.status).toBe('active');
    expect(r.days_remaining).toBeGreaterThanOrEqual(days - 1);
    expect(r.days_remaining).toBeLessThanOrEqual(days + 1);
  });
  it('carries type and grace days into the saved license (ES-1057)', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, repo } = load();
    await svc.activate({ key: sign(kp.privateKey, { graceDays: 3, typeCode: 'T' }) });
    expect(repo.save.mock.calls[0][0]).toMatchObject({ license_type: 'T', grace_days: 3, server_id: null });
    const g = repo.save.mock.calls[0][0];
    expect(Math.round((g.grace_ends_at.getTime() - g.expires_at.getTime()) / DAY)).toBe(3);
  });
  it('a key with 0 grace days has no grace window', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, repo } = load();
    await svc.activate({ key: sign(kp.privateKey, { graceDays: 0 }) });
    const g = repo.save.mock.calls[0][0];
    expect(g.grace_ends_at.getTime()).toBe(g.expires_at.getTime());
  });
  it('a tampered key (changed grace days) is rejected and nothing is saved', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, repo } = load();
    const k: string = sign(kp.privateKey, { graceDays: 0 });
    const parts = k.split('-'); parts[4] = 'ZZ';
    await expect(svc.activate({ key: parts.join('-') })).rejects.toMatchObject({ status: 400 });
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('a key signed by someone else is rejected', async () => {
    useKey(pair().publicKey);
    const { svc } = load();
    await expect(svc.activate({ key: sign(pair().privateKey) })).rejects.toMatchObject({ status: 400 });
  });
  it('an already expired key is rejected', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc } = load();
    await expect(svc.activate({ key: sign(kp.privateKey, { expiryDate: inDays(-1) }) })).rejects.toMatchObject({ status: 400 });
  });
});

describe('server binding (ES-1058)', () => {
  afterEach(() => { delete process.env.LICENSE_PUBLIC_KEY; });

  it('a key issued for this server activates', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, repo } = load();
    const r = await svc.activate({ key: sign(kp.privateKey, { serverId: getServerId() }) });
    expect(r.status).toBe('active'); expect(r.server_bound).toBe(true);
    expect(repo.save.mock.calls[0][0].server_id).toBe(getServerId());
  });
  it('a key issued for another server is refused with this server\'s ID in the message', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, repo } = load();
    const other = getServerId() === 'AAAAAAAAAA' ? 'BBBBBBBBBB' : 'AAAAAAAAAA';
    await expect(svc.activate({ key: sign(kp.privateKey, { serverId: other }) })).rejects.toThrow(/different server/);
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('the server ID is stable and in XXXXX-XXXXX form', () => {
    const { formatServerId, normalizeServerId } = require('../../../src/modules/license/server-id');
    expect(getServerId()).toMatch(/^[A-Z2-7]{10}$/);
    expect(getServerId()).toBe(getServerId());
    expect(formatServerId(getServerId())).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    expect(normalizeServerId(formatServerId(getServerId()).toLowerCase())).toBe(getServerId());
    expect(normalizeServerId('short')).toBeNull();
  });
});

describe('a key meant for another society is refused', () => {
  afterEach(() => { delete process.env.LICENSE_PUBLIC_KEY; });

  it('same society renews: accepted', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, qb } = load();
    qb.getOne.mockResolvedValue({ license_type: 'A', customer_name: 'ACME' });
    await expect(svc.activate({ key: sign(kp.privateKey, { customerCode: 'ACME' }) })).resolves.toMatchObject({ status: 'active' });
  });
  it('a different society code: refused and nothing is changed', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, qb, repo } = load();
    qb.getOne.mockResolvedValue({ license_type: 'A', customer_name: 'ACME' });
    await expect(svc.activate({ key: sign(kp.privateKey, { customerCode: 'BETA' }) })).rejects.toThrow(/different society/);
    expect(repo.save).not.toHaveBeenCalled();
    expect(qb.execute).not.toHaveBeenCalled(); // the current license was not revoked
  });
  it('a society on an older key can move to its first FLM1 key (its old code came from the company name)', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc, qb } = load();
    qb.getOne.mockResolvedValue({ license_type: null, customer_name: 'PAPE' });
    await expect(svc.activate({ key: sign(kp.privateKey, { customerCode: 'K7MQ' }) })).resolves.toMatchObject({ status: 'active' });
  });
  it('a server with no license yet accepts any society code', async () => {
    const kp = pair(); useKey(kp.publicKey);
    const { svc } = load();
    await expect(svc.activate({ key: sign(kp.privateKey, { customerCode: 'K7MQ' }) })).resolves.toMatchObject({ status: 'active' });
  });
});

describe('status rules (ES-914, ES-1057)', () => {
  const { evaluateLicense, CLOCK_ROLLBACK_TOLERANCE_MS } = require('../../../src/modules/license/license-status');
  const sid = 'ABCDEFGHIJ';
  const lic = (o: any = {}) => ({ customer_name: 'A', activated_at: new Date(), expires_at: inDays(60), grace_ends_at: inDays(90), license_type: 'A', grace_days: 30, server_id: null, last_seen_at: new Date(), ...o });

  it('no license: locked', () => { expect(evaluateLicense(null, new Date(), sid)).toMatchObject({ allowed: false, response: { status: 'not_activated' } }); });
  it('active: allowed', () => { expect(evaluateLicense(lic(), new Date(), sid)).toMatchObject({ allowed: true, response: { status: 'active' } }); });
  it('inside grace: allowed, status grace', () => {
    expect(evaluateLicense(lic({ expires_at: inDays(-2), grace_ends_at: inDays(5) }), new Date(), sid)).toMatchObject({ allowed: true, response: { status: 'grace' } });
  });
  it('past grace: locked', () => {
    expect(evaluateLicense(lic({ expires_at: inDays(-40), grace_ends_at: inDays(-10) }), new Date(), sid)).toMatchObject({ allowed: false, response: { status: 'expired' } });
  });
  it('a 0-day grace license locks the moment it expires', () => {
    expect(evaluateLicense(lic({ expires_at: inDays(-1), grace_ends_at: inDays(-1), grace_days: 0 }), new Date(), sid).allowed).toBe(false);
  });
  it('bound to another server: locked with that message', () => {
    const r = evaluateLicense(lic({ server_id: 'ZZZZZZZZZZ' }), new Date(), sid);
    expect(r.allowed).toBe(false); expect(r.response.message).toMatch(/different server/);
  });
  it('bound to this server: allowed', () => { expect(evaluateLicense(lic({ server_id: sid }), new Date(), sid).allowed).toBe(true); });
  it('clock set back by more than the tolerance: locked', () => {
    const r = evaluateLicense(lic({ last_seen_at: new Date(Date.now() + CLOCK_ROLLBACK_TOLERANCE_MS + DAY) }), new Date(), sid);
    expect(r.allowed).toBe(false); expect(r.response.message).toMatch(/date and time/);
  });
  it('a small clock correction is tolerated', () => {
    expect(evaluateLicense(lic({ last_seen_at: new Date(Date.now() + 60 * 60 * 1000) }), new Date(), sid).allowed).toBe(true);
  });
});

describe('license guard (ES-914)', () => {
  const { LicenseGuard } = require('../../../src/modules/license/license.guard');
  const ctx = (type = 'http') => ({ getType: () => type, getHandler: () => ({}), getClass: () => ({}) }) as any;
  const make = (allowed: boolean, skip = false) => {
    const reflector: any = { getAllAndOverride: jest.fn().mockReturnValue(skip) };
    const svc: any = { evaluate: jest.fn().mockResolvedValue({ allowed, response: { status: 'expired', message: 'locked' } }) };
    return { guard: new LicenseGuard(reflector, svc), svc };
  };

  it('lets requests through while the license is valid', async () => { await expect(make(true).guard.canActivate(ctx())).resolves.toBe(true); });
  it('rejects with 403 LICENSE_LOCKED when it is not', async () => {
    await expect(make(false).guard.canActivate(ctx())).rejects.toMatchObject({ status: 403, response: { code: 'LICENSE_LOCKED', success: false } });
  });
  it('license and health routes are exempt and never touch the database', async () => {
    const { guard, svc } = make(false, true);
    await expect(guard.canActivate(ctx())).resolves.toBe(true);
    expect(svc.evaluate).not.toHaveBeenCalled();
  });
  it('non-HTTP contexts are not checked', async () => { await expect(make(false).guard.canActivate(ctx('ws'))).resolves.toBe(true); });
});
