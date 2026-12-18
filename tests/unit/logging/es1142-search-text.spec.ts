import { redactQuery, redactSqlParams, redactUrl, stripNul } from '../../../src/common/logging/redact';
import { walkRedact } from '../../../src/common/logging/service-log.service';

describe('ES-1142 / ES-1143 typed search text and NUL bytes', () => {
  it('blanks the typed text in the url but keeps other params', () => {
    expect(redactUrl('/api/v1/search/global?q=Ramesh%20Kumar&type=member&limit=50')).toBe('/api/v1/search/global?q=[REDACTED]&type=member&limit=50');
    expect(redactUrl('/api/v1/search/suggestions?limit=5&query=900001234')).toBe('/api/v1/search/suggestions?limit=5&query=[REDACTED]');
  });
  it('blanks the typed text in the parsed query object', () => {
    expect(redactQuery({ q: 'Ramesh', type: 'all' })).toEqual({ q: '[REDACTED]', type: 'all' });
  });
  it('hides LIKE patterns in SQL parameters only', () => {
    expect(redactSqlParams(['%ramesh%', 50, 'abc', '900001234'])).toEqual(['%[REDACTED]%', 50, 'abc', '900001234']);
  });
  it('removes NUL characters so a log row can be stored', () => {
    expect(stripNul('a\u0000b%00c')).toBe('abc');
    expect(walkRedact({ message: 'x\u0000y', nested: ['\u0000z'] }, 0)).toEqual({ message: 'xy', nested: ['z'] });
  });
});

import { bodyShape, isPersonalDataRoute } from '../../../src/common/logging/redact';

describe('ES-1145 access log keeps only the shape of personal-data bodies', () => {
  it('recognises personal-data routes', () => {
    for (const u of ['/api/v1/members/900000002', '/api/v1/member-status/list?offset=0', '/api/v1/reports/voters-list', '/api/v1/search/global?q=x', '/api/v1/mobile/auth/login', '/api/v1/admin/mobile/members'])
      expect(isPersonalDataRoute(u)).toBe(true);
    for (const u of ['/api/v1/loans/cases', '/api/v1/transactions/vouchers', '/api/v1/admin/config/system', '/api/v1/admin/backup/list'])
      expect(isPersonalDataRoute(u)).toBe(false);
  });
  it('keeps names and sizes, never values', () => {
    expect(bodyShape({ name: 'Ramesh Kumar', age: 40, active: true, rows: [{ name: 'A', mbno: 1 }, { name: 'B' }] })).toEqual({
      name: '[text:12]',
      age: 'number',
      active: 'boolean',
      rows: { _array: 2, first: { name: '[text:1]', mbno: 'number' } },
    });
  });
});
