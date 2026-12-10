import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// Contract between the separate License Generator app (F:/company/license-generator) and this backend:
// every key the generator signs must be accepted by verifyV3Key and by the service. Skipped when the
// generator project is not next to this one.
const generatorKeys = path.resolve(__dirname, '../../../../../license-generator/src/core/keys.js');
const HAVE_GENERATOR = fs.existsSync(generatorKeys);
const d = HAVE_GENERATOR ? describe : describe.skip;
const DAY = 86_400_000;

d('license generator app <-> backend contract', () => {
  const gen = HAVE_GENERATOR ? require(generatorKeys) : null;
  const kp = crypto.generateKeyPairSync('ed25519');
  const sign = (o: any = {}) => {
    const dates = gen.computeDates({ amount: 10, unit: 'm', graceDays: 14 });
    return gen.signKey(kp.privateKey, {
      productPrefix: 'FLM1', societyCode: 'K7MQ', expiryDay: dates.expiryDay, issuedDay: dates.issuedDay,
      graceDays: 14, typeCode: 'A', serverId: null, ...o,
    });
  };
  beforeEach(() => { process.env.LICENSE_PUBLIC_KEY = (kp.publicKey.export({ type: 'spki', format: 'pem' }) as string).replace(/\n/g, '\\n'); });
  afterEach(() => { delete process.env.LICENSE_PUBLIC_KEY; });

  it('the backend verifier accepts a generator key and reads the same fields', () => {
    const { verifyV3Key } = require('../../../src/modules/license/license-crypto');
    const dates = gen.computeDates({ amount: 1, unit: 'w', graceDays: 3 });
    const k = sign({ expiryDay: dates.expiryDay, issuedDay: dates.issuedDay, graceDays: 3, typeCode: 'T', serverId: 'ABCDEFGHIJ' });
    const v = verifyV3Key(k);
    expect(v).toMatchObject({ customerCode: 'K7MQ', graceDays: 3, typeCode: 'T', serverId: 'ABCDEFGHIJ' });
    expect(parseInt(v.expiryEncoded, 36)).toBe(dates.expiryDay);
    expect(parseInt(v.issuedEncoded, 36)).toBe(dates.issuedDay);
  });

  it('the service activates a generator key: 10 months, 14 days grace', async () => {
    let LicenseService: any;
    jest.isolateModules(() => { LicenseService = require('../../../src/modules/license/license.service').LicenseService; });
    const qb: any = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}), getOne: jest.fn() };
    const repo: any = { createQueryBuilder: jest.fn().mockReturnValue(qb), findOne: jest.fn().mockResolvedValue(null), create: jest.fn((x) => ({ ...x })), save: jest.fn(async (x) => x), query: jest.fn(), update: jest.fn() };
    repo.manager = { transaction: async (fn: any) => fn({ getRepository: () => repo }) };
    const r = await new LicenseService(repo).activate({ key: sign() });
    expect(r.status).toBe('active');
    expect(r.customer_name).toBe('K7MQ');
    expect(r.days_remaining).toBeGreaterThan(290);
    const saved = repo.save.mock.calls[0][0];
    expect(Math.round((saved.grace_ends_at.getTime() - saved.expires_at.getTime()) / DAY)).toBe(14);
  });

  it('a key signed with a different key pair is rejected', async () => {
    const { verifyV3Key } = require('../../../src/modules/license/license-crypto');
    const other = crypto.generateKeyPairSync('ed25519');
    const dates = gen.computeDates({ amount: 1, unit: 'y', graceDays: 30 });
    const k = gen.signKey(other.privateKey, { productPrefix: 'FLM1', societyCode: 'K7MQ', expiryDay: dates.expiryDay, issuedDay: dates.issuedDay, graceDays: 30, typeCode: 'A', serverId: null });
    expect(verifyV3Key(k)).toBeNull();
  });
});
