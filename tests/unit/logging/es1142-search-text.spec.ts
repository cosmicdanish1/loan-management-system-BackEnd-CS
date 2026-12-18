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
