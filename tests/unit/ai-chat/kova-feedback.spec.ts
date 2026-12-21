import { KovaFeedbackService } from '../../../src/modules/ai-chat/kova-feedback.service';
import { answerKey, maskIdentifiers, questionKey, similarity } from '../../../src/modules/ai-chat/kova-similarity';

/** a small in-memory stand-in for a TypeORM repository */
function fakeRepo(start = 1) {
  const rows: any[] = [];
  let next = start;
  const match = (r: any, where: any = {}) => Object.entries(where).every(([k, v]: any) => (v && typeof v === 'object' && 'value' in v ? true : String(r[k]) === String(v)));
  return {
    rows,
    create: (x: any) => ({ ...x }),
    save: jest.fn(async (x: any) => { if (x.id === undefined) { x.id = next++; rows.push(x); } else { Object.assign(rows.find((r) => r.id === x.id), x); } return x; }),
    findOne: jest.fn(async ({ where }: any) => rows.find((r) => match(r, where)) ?? null),
    find: jest.fn(async ({ where }: any = {}) => rows.filter((r) => match(r, where))),
    count: jest.fn(async ({ where }: any = {}) => rows.filter((r) => match(r, where)).length),
    update: jest.fn(async (w: any, patch: any) => { const hit = rows.filter((r) => match(r, w)); hit.forEach((r) => Object.assign(r, patch)); return { affected: hit.length }; }),
    delete: jest.fn(async () => ({ affected: 0 })),
    query: jest.fn(async () => []),
  };
}
const make = () => { const fb = fakeRepo(); const fx = fakeRepo(); return { svc: new KovaFeedbackService(fb as any, fx as any), fb, fx }; };
const dislike = (over: any = {}) => ({ value: -1, kind: 'help', question: 'How do I print a passbook?', answerText: 'Navigate to Masters then Member Master then Passbook Parameter Setting and print', ...over });

describe('what counts as the same question or answer', () => {
  it('numbers and dates do not matter, filler words do not matter', () => {
    expect(similarity(questionKey('Show the demand list for DEC 2026'), questionKey('demand list for JAN 2027'))).toBeGreaterThanOrEqual(0.75);
    expect(questionKey('member 610031521 ledger')).toBe(questionKey('ledger of member 610031599'));
    expect(similarity(questionKey('balance sheet'), questionKey('print a passbook'))).toBe(0);
    expect(similarity('', 'a b')).toBe(0);
  });
  it('long numbers and e-mail addresses are hidden before anything is stored', () => {
    expect(maskIdentifiers('member 610031521 mail a.b@x.com')).toBe('member [number] mail [email]');
    expect(answerKey('Open Administration then Passbook Parameter Setting')).toContain('passbook');
  });
});

describe('feedback is stored without data and can be changed', () => {
  it('stores a dislike with its reason, a masked question and the answer key', async () => {
    const { svc, fb } = make();
    await svc.submit({ id: 7, username: 'u' }, dislike({ question: 'Ledger of member 610031521', comment: ' wrong  member ', reason: 'wrong_data', ref: 'k1' }));
    expect(fb.rows[0]).toMatchObject({ userId: 7, value: -1, reason: 'wrong_data', comment: 'wrong member', question: 'Ledger of member [number]', kind: 'help', status: 'open' });
    expect(fb.rows[0].answerKey).toContain('passbook');
  });
  it('a changed mind on the same answer updates the same row; a like drops the reason', async () => {
    const { svc, fb } = make();
    await svc.submit({ id: 7 }, dislike({ ref: 'k1', reason: 'other', comment: 'x' }));
    await svc.submit({ id: 7 }, dislike({ ref: 'k1', value: 1, reason: 'other', comment: 'x' }));
    expect(fb.rows).toHaveLength(1);
    expect(fb.rows[0]).toMatchObject({ value: 1, reason: null, comment: null });
  });
  it('refuses a wrong value, kind or empty question; keeps an unknown reason out', async () => {
    const { svc, fb } = make();
    await expect(svc.submit({ id: 7 }, dislike({ value: 0 }))).rejects.toThrow(/value/);
    await expect(svc.submit({ id: 7 }, dislike({ kind: 'x' }))).rejects.toThrow(/kind/);
    await expect(svc.submit({ id: 7 }, dislike({ question: '  ' }))).rejects.toThrow(/question/);
    await svc.submit({ id: 7 }, dislike({ reason: 'made_up' }));
    expect(fb.rows[0].reason).toBeNull();
  });
  it('a tool answer never stores answer text', async () => {
    const { svc, fb } = make();
    await svc.submit({ id: 7 }, { value: -1, kind: 'tool', tool: 'balance_sheet', question: 'balance sheet', answerText: 'rows rows rows' });
    expect(fb.rows[0]).toMatchObject({ tool: 'balance_sheet', answerText: null, answerKey: null });
  });
});

describe('what a dislike changes for the next similar question', () => {
  it('the person who disliked a tool does not get that tool again; another person still does', async () => {
    const { svc } = make();
    await svc.submit({ id: 7 }, { value: -1, kind: 'tool', tool: 'day_book', question: 'checklist for day end' });
    expect((await svc.rulesFor(7, 'Checklist for day end')).avoidTools).toEqual(['day_book']);
    expect((await svc.rulesFor(8, 'checklist for day end')).avoidTools).toEqual([]);
  });
  it('two different people disliking the same tool blocks it for everyone', async () => {
    const { svc } = make();
    await svc.submit({ id: 7 }, { value: -1, kind: 'tool', tool: 'day_book', question: 'checklist for day end' });
    await svc.submit({ id: 8 }, { value: -1, kind: 'tool', tool: 'day_book', question: 'checklist for day end' });
    expect((await svc.rulesFor(9, 'checklist for day end')).avoidTools).toEqual(['day_book']);
  });
  it('a disliked written answer is not repeated to that person, and an unrelated question is untouched', async () => {
    const { svc } = make();
    await svc.submit({ id: 7 }, dislike());
    const r = await svc.rulesFor(7, 'how to print passbook');
    expect(r.avoidAnswers).toHaveLength(1);
    expect(KovaFeedbackService.repeatsDisliked('Navigate to Masters, Member Master, Passbook Parameter Setting, then print.', r.avoidAnswers)).toBe(true);
    expect(KovaFeedbackService.repeatsDisliked('Open Administration, Certificate Setting and Printing, Passbook Parameter Setting. Use Find, then Save.', r.avoidAnswers)).toBe(false);
    expect((await svc.rulesFor(7, 'show the balance sheet')).avoidAnswers).toEqual([]);
    expect((await svc.rulesFor(8, 'how to print passbook')).avoidAnswers).toEqual([]);
  });
  it('a likes never block anything', async () => {
    const { svc } = make();
    await svc.submit({ id: 7 }, { value: 1, kind: 'tool', tool: 'day_book', question: 'checklist for day end' });
    expect(await svc.rulesFor(7, 'checklist for day end')).toEqual({ correction: null, avoidTools: [], avoidAnswers: [] });
  });
  it('a failing database means no rules, never an error', async () => {
    const { svc, fb } = make();
    fb.find.mockRejectedValueOnce(new Error('db down'));
    expect(await svc.rulesFor(7, 'anything here')).toEqual({ correction: null, avoidTools: [], avoidAnswers: [] });
  });
});

describe('the administrator fixes or ignores a dislike', () => {
  it('a written answer becomes the answer for that kind of question for everyone, and closes the matching dislikes', async () => {
    const { svc, fb } = make();
    await svc.submit({ id: 7 }, dislike());
    await svc.submit({ id: 8 }, dislike({ question: 'how to print passbook' }));
    const r = await svc.fix(String(fb.rows[0].id), 'Open Administration > Certificate Setting & Printing > Passbook Parameter Setting.', 'admin');
    expect(r.fixed).toBe(2);
    expect(fb.rows.every((x) => x.status === 'fixed')).toBe(true);
    for (const who of [7, 8, 9]) expect((await svc.rulesFor(who, 'How do I print a passbook?')).correction).toContain('Administration');
  });
  it('refuses a too short answer and an unknown feedback id', async () => {
    const { svc, fb } = make();
    await svc.submit({ id: 7 }, dislike());
    await expect(svc.fix(String(fb.rows[0].id), 'no', 'admin')).rejects.toThrow(/5 to 2000/);
    await expect(svc.fix('999', 'a proper answer here', 'admin')).rejects.toThrow(/not found/);
  });
  it('an ignored dislike has no effect any more; a removed correction stops being used', async () => {
    const { svc, fb, fx } = make();
    await svc.submit({ id: 7 }, dislike());
    expect(await svc.ignore(String(fb.rows[0].id), 'admin')).toBe(true);
    expect((await svc.rulesFor(7, 'how to print passbook')).avoidAnswers).toEqual([]);
    await svc.submit({ id: 7 }, dislike({ ref: 'again' }));
    await svc.fix(String(fb.rows[1].id), 'The right answer is this one.', 'admin');
    expect(await svc.removeCorrection(fx.rows[0].id)).toBe(true);
    expect((await svc.rulesFor(7, 'how to print passbook')).correction).toBeNull();
  });
});
