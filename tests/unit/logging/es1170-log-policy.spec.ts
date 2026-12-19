import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LogPolicyService } from '../../../src/modules/admin/services/log-policy.service';
import { getLogPolicy, saveLogPolicy, validatePolicyPatch } from '../../../src/common/logging/log-policy';

describe('ES-1170 log policy', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logpolicy-'));
    process.env.LOG_POLICY_FILE = path.join(dir, 'log-policy.json');
    saveLogPolicy({}, true);
  });
  afterAll(() => { delete process.env.LOG_POLICY_FILE; });

  it('starts with the built-in defaults', () => {
    expect(getLogPolicy()).toMatchObject({ ordinaryDays: 60, auditDays: 365, dbQueriesDays: 3, totalGb: 5, sqlMaxPerRequest: 40 });
  });
  it('refuses values below the protected minimum and unknown keys', () => {
    expect(() => validatePolicyPatch({ auditDays: 30 })).toThrow(/lowest allowed/);
    expect(() => validatePolicyPatch({ totalGb: 1 })).toThrow(/lowest allowed/);
    expect(() => validatePolicyPatch({ redaction: 0 })).toThrow(/Unknown/);
    expect(() => validatePolicyPatch({ dbQueriesGb: 6 })).toThrow(/smaller than/);
  });
  it('saves and reads back, and resets', () => {
    saveLogPolicy(validatePolicyPatch({ ordinaryDays: 30, totalGb: 10 }));
    expect(getLogPolicy()).toMatchObject({ ordinaryDays: 30, totalGb: 10 });
    saveLogPolicy({}, true);
    expect(getLogPolicy().ordinaryDays).toBe(60);
  });

  describe('developer PIN and token', () => {
    const svc = new LogPolicyService({ get: (k: string) => (k === 'JWT_SECRET' ? 'unit-test-secret-unit-test-secret' : undefined) } as any, { usage: () => [], lastRun: undefined } as any);
    it('refuses a wrong PIN and locks after 5 tries', () => {
      for (let i = 0; i < 5; i++) expect(() => svc.unlock('0000', 'u1')).toThrow(/Wrong developer PIN/);
      expect(() => svc.unlock('0000', 'u1')).toThrow(/Too many/);
    });
    it('a token is tied to its user and is refused when altered or missing', () => {
      const prev = process.env.X; void prev;
      const sha = require('crypto').createHash('sha256').update('4321').digest('hex');
      const s2 = new LogPolicyService({ get: (k: string) => (k === 'JWT_SECRET' ? 'unit-test-secret-unit-test-secret' : k === 'DEVELOPER_PIN_SHA256' ? sha : undefined) } as any, { usage: () => [] } as any);
      const { token } = s2.unlock('4321', 'alice');
      expect(() => s2.assertDeveloper(token, 'alice')).not.toThrow();
      expect(() => s2.assertDeveloper(token, 'bob')).toThrow(/PIN required/);
      expect(() => s2.assertDeveloper(token.slice(0, -2) + 'xx', 'alice')).toThrow(/PIN required/);
      expect(() => s2.assertDeveloper(undefined, 'alice')).toThrow(/PIN required/);
    });
  });
});
