import { HttpException, HttpStatus } from '@nestjs/common';
import { isExpectedRefusal, isQuietPoll } from '../../../src/common/logging/expected-error';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '../../../src');

describe('ES-1239 expected refusals', () => {
  it('flags a chosen 503 and not a real one', () => {
    expect(isExpectedRefusal(new HttpException({ statusCode: 503, message: 'off', expected: true }, 503))).toBe(true);
    expect(isExpectedRefusal(new HttpException({ statusCode: 503, message: 'engine down' }, HttpStatus.SERVICE_UNAVAILABLE))).toBe(false);
    expect(isExpectedRefusal(new Error('x'))).toBe(false);
    expect(isExpectedRefusal(undefined)).toBe(false);
  });
  it('the Kova load states are marked expected', () => {
    const text = fs.readFileSync(path.join(SRC, 'modules/ai-chat/kova-load.service.ts'), 'utf8');
    expect(text).toMatch(/message: msg, expected: true/);
  });
});

describe('ES-1238 quiet polls', () => {
  it('only a GET of the load status is quiet', () => {
    expect(isQuietPoll('GET', '/api/v1/ai-chat/kova/load')).toBe(true);
    expect(isQuietPoll('GET', '/api/v1/ai-chat/kova/load/me')).toBe(true);
    expect(isQuietPoll('POST', '/api/v1/ai-chat/kova/load/enabled')).toBe(false);
    expect(isQuietPoll('POST', '/api/v1/ai-chat/kova/load/settings')).toBe(false);
    expect(isQuietPoll('GET', '/api/v1/ai-chat/kova/history')).toBe(false);
  });
});

describe('ES-1158 noise', () => {
  const read = (f: string) => fs.readFileSync(path.join(SRC, f), 'utf8');
  it('a failed statement is one error line, not two', () => {
    expect(read('common/logging/query-result-logger.ts')).toMatch(/logger\.debug\(\s*safeStringify\(\{ type: 'query_result_error'/);
  });
  it('the master bypass line is debug', () => {
    expect(read('modules/auth/guards/role.guard.ts')).toMatch(/logger\.debug\(`Master bypass/);
  });
  it('member lookup writes one line with real numbers', () => {
    const t = read('modules/member/services-v2/member-lookup.service.ts');
    expect((t.match(/this\.logger\.log\(/g) || []).length).toBe(1);
    expect(t).not.toMatch(/limit \$\{limit\}/);
  });
});
