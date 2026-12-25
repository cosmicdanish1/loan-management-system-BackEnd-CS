import { BadRequestException, NotFoundException } from '@nestjs/common';
import { contentBody, ContentService } from '../../../src/modules/mobile/admin/content.service';

function build(published: any[] = [], accepted: any[] = []) {
  const ds = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('DISTINCT ON (key)')) return published;
      if (sql.startsWith('SELECT body')) return published.slice(0, 1);
      if (sql.includes('FROM mobile_consent')) return accepted;
      if (sql.includes('INSERT INTO mobile_content')) return [{ version: 3 }];
      return [];
    }),
  };
  return { svc: new ContentService(ds as any), ds };
}
const ran = (ds: any, text: string) => ds.query.mock.calls.filter(([sql]: [string]) => sql.includes(text)).length;

describe('content (ES-242)', () => {
  it('keeps only the filled contact fields and refuses empty content', () => {
    expect(contentBody('contacts', { phone: ' 0788 1 ', email: '', other: 'x' })).toBe('{"phone":"0788 1"}');
    for (const [key, value] of [['contacts', {}], ['terms', '  '], ['faq', [{ question: 'Q', answer: '' }]], ['faq', 'no']] as const) {
      expect(() => contentBody(key, value)).toThrow(BadRequestException);
    }
  });
  it('publishes a new version, but not an unchanged one', async () => {
    await expect(build([{ key: 'terms', version: 2, body: 'old' }]).svc.publish('terms', 'new', 's')).resolves.toEqual({ key: 'terms', version: 3 });
    const same = build([{ key: 'terms', version: 2, body: 'old' }]);
    await expect(same.svc.publish('terms', 'old', 's')).rejects.toBeInstanceOf(BadRequestException);
    expect(ran(same.ds, 'INSERT')).toBe(0);
  });
  it('lists what the member has not accepted and records only the newest version', async () => {
    const b = build([{ key: 'terms', version: 2, body: 't' }, { key: 'privacy', version: 1, body: 'p' }, { key: 'faq', version: 4, body: '[]' }], [{ doc_type: 'PRIVACY', v: 1 }]);
    await expect(b.svc.pendingConsent('1')).resolves.toEqual({ pending: [{ key: 'terms', version: 2 }] });
    await expect(b.svc.accept('1', { termsVersion: 1 }, undefined)).rejects.toBeInstanceOf(BadRequestException);
    await b.svc.accept('1', { termsVersion: 2 }, undefined);
    expect(ran(b.ds, 'INSERT INTO mobile_consent')).toBe(1);
  });
  it('checks office timings', async () => {
    for (const bad of [{ open: '9', close: '18:00', days: [1] }, { open: '18:00', close: '10:00', days: [1] }, { open: '10:00', close: '18:00', days: [9] }]) {
      await expect(build().svc.setOffice(bad, 's')).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(build().svc.setOffice({ open: '10:00', close: '17:00', days: [2, 1, 1] }, 's')).resolves.toMatchObject({ days: [1, 2] });
  });
  it('has no other documents', async () => {
    await expect(build().svc.document('faq')).rejects.toBeInstanceOf(NotFoundException);
  });
});
