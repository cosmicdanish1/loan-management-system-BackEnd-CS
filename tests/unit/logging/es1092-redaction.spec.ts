import { walkRedact } from '../../../src/common/logging/service-log.service';
import { redactText } from '../../../src/common/logging/redact';

describe('ES-1092 service_log redaction', () => {
  it('redacts keys and survives a string value that itself holds key: value text', () => {
    const out: any = walkRedact({
      password: 'Secret#1', bankAccount: '123456789012', mobile: '9876543210', accNo: 'SB001',
      note: 'Authorization: Basic dXNlcjpwYXNz and mobile=9876543210',
      nested: [{ token: 'abc', name: 'ok' }],
    }, 0);
    expect(out.password).toBe('[REDACTED]');
    expect(out.bankAccount).toBe('[REDACTED]');
    expect(out.mobile).toBe('[REDACTED]');
    expect(out.accNo).toBe('SB001');
    expect(out.note).not.toContain('dXNlcjpwYXNz');
    expect(out.note).not.toContain('9876543210');
    expect(out.nested[0].token).toBe('[REDACTED]');
    expect(out.nested[0].name).toBe('ok');
  });
  it('masks the whole Basic credential in text', () => {
    expect(redactText('Authorization: Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz');
  });
});
