import { redactUrl, redactQuery, redactSqlParams, isSensitiveField } from '../../../src/common/logging/redact';
import { walkRedact } from '../../../src/common/logging/service-log.service';
import { ClsServiceManager } from 'nestjs-cls';

describe('ES-1147 typed text in URLs', () => {
  it('blanks name-like and search-like query values, keeps the rest', () => {
    const u = redactUrl('/api/v1/reports/voters-list?name=zzfinal987&memberName=Sharma&officeId=12&page=2&Search=abc');
    expect(u).toContain('name=[REDACTED]');
    expect(u).toContain('memberName=[REDACTED]');
    expect(u).toContain('Search=[REDACTED]');
    expect(u).toContain('officeId=12');
    expect(u).toContain('page=2');
    expect(u).not.toContain('zzfinal987');
    expect(u).not.toContain('Sharma');
  });
  it('blanks the same keys in the parsed query', () => {
    const q: any = redactQuery({ name: 'zz', phone: '99', page: '1' });
    expect(q.name).toBe('[REDACTED]');
    expect(q.phone).toBe('[REDACTED]');
    expect(q.page).toBe('1');
  });
});

describe('ES-1147 SQL parameters on a search request', () => {
  it('hides text parameters only while the request is a search', () => {
    expect(redactSqlParams(['zzfinal987', 50])).toEqual(['zzfinal987', 50]);
    const cls: any = ClsServiceManager.getClsService();
    const spy = jest.spyOn(ClsServiceManager, 'getClsService').mockReturnValue({ get: (k: string) => (k === 'typedSearch' ? true : undefined) } as any);
    expect(redactSqlParams(['zzfinal987', 50])).toEqual(['[REDACTED]', 50]);
    spy.mockRestore();
    void cls;
  });
});

describe('ES-1148 field names', () => {
  it('redacts aadhaar and pan by name, whatever the value looks like', () => {
    const out: any = walkRedact({ aadhaar: '123412341234', pan: 'ABCDE1234F', Aadhar: 'x', note: 'ok', panel: 'keep', tokensUsed: 5, refreshToken: 't', mobileNo: '9' }, 0);
    expect(out.aadhaar).toBe('[REDACTED]');
    expect(out.pan).toBe('[REDACTED]');
    expect(out.Aadhar).toBe('[REDACTED]');
    expect(out.refreshToken).toBe('[REDACTED]');
    expect(out.mobileNo).toBe('[REDACTED]');
    expect(out.panel).toBe('keep');
    expect(out.tokensUsed).toBe(5);
    expect(out.note).toBe('ok');
  });
  it('isSensitiveField', () => {
    expect(isSensitiveField('pin')).toBe(true);
    expect(isSensitiveField('pinned')).toBe(false);
  });
});
