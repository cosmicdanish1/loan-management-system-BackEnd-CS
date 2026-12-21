import { AiChatController } from '../../../src/modules/ai-chat/ai-chat.controller';

const make = (over: any = {}) => {
  const kova: any = { ask: jest.fn().mockResolvedValue({ kind: 'message', text: 'tool path' }) };
  const kovaData: any = { recordHelp: jest.fn().mockResolvedValue('chat-1'), record: jest.fn() };
  const kovaLoad: any = { guard: jest.fn((_id: number, fn: () => Promise<any>) => fn()), run: jest.fn((_id: number, fn: () => Promise<any>) => fn()) };
  const c = new AiChatController({} as any, undefined, kova, kovaData, undefined, undefined, undefined, undefined, over.noLoad ? undefined : kovaLoad);
  return { c, kova, kovaData, kovaLoad };
};
const req = { user: { id: 7, username: 'u' } };

describe('tools/ask answers a checklist or diagram request from the checked list', () => {
  it('returns the checklist with its sources and saves the note, without trying any tool', async () => {
    const { c, kova, kovaData, kovaLoad } = make();
    const r: any = await c.askTools({ question: 'Checklist for day end' }, req);
    expect(r.kind).toBe('guide');
    expect(r.text).toContain('- [ ] Open **Day-End**');
    expect(r.sources).toEqual([{ title: 'Day-End documentation', heading: 'Step-by-step user guide' }]);
    expect(r.chatId).toBe('chat-1');
    expect(kova.ask).not.toHaveBeenCalled();
    expect(kovaData.recordHelp).toHaveBeenCalledWith(7, 'Checklist for day end', expect.stringContaining('Day-End'), undefined, [{ title: 'Day-End documentation', heading: 'Step-by-step user guide' }]);
    expect(kovaLoad.guard).toHaveBeenCalled();
  });

  it('also works when load control is not installed, and still returns the sources', async () => {
    const { c } = make({ noLoad: true });
    const r: any = await c.askTools({ question: 'give me a diagram of how a loan gets sanctioned' }, req);
    expect(r.kind).toBe('guide');
    expect(r.text).toContain('```mermaid');
    expect(r.sources[0].title).toContain('Loan Application');
  });

  it('a normal question still goes to the tool agent', async () => {
    const { c, kova } = make();
    const r: any = await c.askTools({ question: 'Show the demand list for DEC 2026' }, req);
    expect(kova.ask).toHaveBeenCalled();
    expect(r.kind).toBe('message');
  });
});
