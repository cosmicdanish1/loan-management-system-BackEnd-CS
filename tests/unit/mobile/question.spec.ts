import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { lastValueFrom, of } from 'rxjs';
import { MemberEtagInterceptor } from '../../../src/modules/mobile/data/response-cache.interceptor';
import { AskDto } from '../../../src/modules/mobile/questions/member-question.controller';
import { AnswerDto } from '../../../src/modules/mobile/questions/staff-question.controller';
import { decodeBefore, encodeBefore, plainText, toStatus, toStored } from '../../../src/modules/mobile/questions/question.types';
import { isPersonalDataRoute } from '../../../src/common/logging/redact';

const problems = (cls: any, v: object) => validateSync(plainToInstance(cls, v) as object).map((e) => e.property);

describe("members' questions (COM-04)", () => {
  it('keeps the text plain: line breaks yes, control characters no, nothing escaped', () => {
    expect(plainText('  a\r\nb\u0000\u0007 <b>&amp; ₹ मेरा\t😀 ')).toBe('a\nb <b>&amp; ₹ मेरा\t😀');
    expect(plainText('x\ud800')).toBe('x\ufffd');
    expect(plainText(5)).toBe(5);
  });
  it('takes the five topics and 1 to 500 characters', () => {
    expect(problems(AskDto, { topic: 'deposit', text: 'x'.repeat(500) })).toEqual([]);
    expect(problems(AskDto, { topic: 'deposit', text: 'x'.repeat(501) })).toEqual(['text']);
    for (const text of ['', '  \n ', undefined, 7, { a: 1 }, ['a']]) expect(problems(AskDto, { topic: 'loans', text })).toEqual(['text']);
    for (const topic of ['fd', '', undefined, ['loans', 'x']]) expect(problems(AskDto, { topic, text: 'x' })).toEqual(['topic']);
    expect(problems(AnswerDto, { text: 'x'.repeat(1000), lastMessageId: '12' })).toEqual([]);
    expect(problems(AnswerDto, { text: 'x'.repeat(1001), lastMessageId: 'a' }).sort()).toEqual(['lastMessageId', 'text']);
  });
  it('turns the stored status into the three steps of the app and back', () => {
    for (const s of ['SENT', 'READ', 'ANSWERED'] as const) expect(toStatus(toStored[s])).toBe(s);
  });
  it('a broken cursor starts at the beginning', () => {
    expect(decodeBefore(encodeBefore('42'))).toBe('42');
    for (const c of [undefined, 'zzz', encodeBefore('1; DROP'), Buffer.from('null').toString('base64url')]) expect(decodeBefore(c)).toBeNull();
  });
  it('the access log keeps only the shape of these bodies, never the words', () => {
    expect(isPersonalDataRoute('/api/v1/mobile/requests/5/messages')).toBe(true);
    expect(isPersonalDataRoute('/api/v1/admin/mobile/questions/5/answer')).toBe(true);
  });
  it('GET answers are never remembered, but still carry the ETag', async () => {
    const i = new MemberEtagInterceptor();
    let n = 0;
    const headers: Record<string, string> = {};
    const run = () => lastValueFrom(i.intercept(
      { switchToHttp: () => ({ getRequest: () => ({ method: 'GET', originalUrl: '/x', user: { mbno: '5' }, headers: {} }), getResponse: () => ({ setHeader: (k: string, v: string) => (headers[k] = v) }) }) } as any,
      { handle: () => of({ n: ++n }) },
    ));
    expect([await run(), await run()]).toEqual([{ n: 1 }, { n: 2 }]);
    expect(headers.ETag).toBeTruthy();
  });
});
