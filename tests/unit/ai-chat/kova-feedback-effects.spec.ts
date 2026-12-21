import { AiChatService } from '../../../src/modules/ai-chat/ai-chat.service';
import { AiChatController } from '../../../src/modules/ai-chat/ai-chat.controller';
import { KovaFeedbackService } from '../../../src/modules/ai-chat/kova-feedback.service';
import { answerKey } from '../../../src/modules/ai-chat/kova-similarity';

const cfg = (o: Record<string, string> = {}) => ({ get: (k: string) => o[k] }) as any;
const gemini = (text: string) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const ask = [{ role: 'user', content: 'How do I print a passbook?' }];
const bad = 'Navigate to Masters then Member Master then Passbook Parameter Setting and print the passbook';

describe('what feedback changes in the help chat', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; jest.restoreAllMocks(); });
  const svc = (rules: any) => new AiChatService(cfg({ GEMINI_API_KEYS: 'k1' }), undefined, undefined, undefined, { rulesFor: jest.fn().mockResolvedValue(rules) } as any);

  it('an administrator\'s corrected answer is used instead of the model', async () => {
    global.fetch = jest.fn() as any;
    const seen: string[] = [];
    const r = await svc({ correction: 'Open Administration > Passbook Parameter Setting.', avoidTools: [], avoidAnswers: [] }).chat(ask, { userId: '7' }, (t) => seen.push(t));
    expect(r.reply).toBe('Open Administration > Passbook Parameter Setting.');
    expect(r.sources?.[0]?.title).toContain('checked by an administrator');
    expect(seen.join('')).toBe(r.reply);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('an answer like the disliked one is replaced by an honest sentence, and it is streamed only once', async () => {
    global.fetch = jest.fn(async () => gemini('Navigate to Masters, Member Master, Passbook Parameter Setting and print the passbook.')) as any;
    const seen: string[] = [];
    const r = await svc({ correction: null, avoidTools: [], avoidAnswers: [answerKey(bad)] }).chat(ask, { userId: '7' }, (t) => seen.push(t));
    expect(r.reply).toMatch(/marked as wrong by staff/);
    expect(r.sources).toEqual([]);
    expect(seen).toEqual([r.reply]);
  });

  it('a different, new answer is shown normally', async () => {
    global.fetch = jest.fn(async () => gemini('Open Administration, then Certificate Setting and Printing, then Passbook Parameter Setting. Use Find, then Save.')) as any;
    const r = await svc({ correction: null, avoidTools: [], avoidAnswers: [answerKey(bad)] }).chat(ask, { userId: '7' });
    expect(r.reply).toContain('Certificate Setting and Printing');
  });

  it('with no rules nothing changes', async () => {
    global.fetch = jest.fn(async () => gemini('hello')) as any;
    expect((await svc({ correction: null, avoidTools: [], avoidAnswers: [] }).chat(ask, { userId: '7' })).reply).toBe('hello');
  });
});

describe('what feedback changes in tools/ask', () => {
  const req = { user: { id: 7, username: 'u' } };
  const make = (rules: any) => {
    const kova: any = { ask: jest.fn().mockResolvedValue({ kind: 'message', text: 'tool path' }) };
    const kovaData: any = { recordHelp: jest.fn().mockResolvedValue('chat-1') };
    const fb: any = { rulesFor: jest.fn().mockResolvedValue(rules) };
    return { kova, kovaData, c: new AiChatController({} as any, undefined, kova, kovaData, undefined, undefined, undefined, undefined, undefined, fb as KovaFeedbackService) };
  };

  it('a corrected answer is returned as a guide answer with its source, before any checklist or tool', async () => {
    const { c, kova } = make({ correction: 'The checked answer.', avoidTools: [], avoidAnswers: [] });
    const r: any = await c.askTools({ question: 'Checklist for day end' }, req);
    expect(r).toMatchObject({ kind: 'guide', text: 'The checked answer.' });
    expect(r.sources[0].title).toContain('checked by an administrator');
    expect(kova.ask).not.toHaveBeenCalled();
  });

  it('tools that were disliked for this kind of question are kept away from the model', async () => {
    const { c, kova } = make({ correction: null, avoidTools: ['day_book'], avoidAnswers: [] });
    await c.askTools({ question: 'something about the day' }, req);
    expect(kova.ask).toHaveBeenCalledWith('something about the day', expect.anything(), { exclude: ['day_book'] });
  });
});
