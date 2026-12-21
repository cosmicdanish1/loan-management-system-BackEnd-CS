import { KovaDataService, replyNote, withSources, KOVA_HISTORY_DAYS, KOVA_AUDIT_DAYS } from '../../../src/modules/ai-chat/kova-data.service';
import { kovaConversationsDumpArg, setKeepKovaConversationsInBackup } from '../../../src/modules/shared/utils/backup-excludes';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';

const chatRepo = () => ({ findOne: jest.fn().mockResolvedValue(null), save: jest.fn().mockResolvedValue({ id: '11111111-1111-1111-1111-111111111111' }), create: jest.fn((x: any) => x), update: jest.fn().mockResolvedValue({ affected: 1 }), delete: jest.fn().mockResolvedValue({ affected: 1 }), find: jest.fn().mockResolvedValue([]) });
const repo = () => ({ insert: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({ affected: 2 }), find: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0), query: jest.fn().mockResolvedValue([]) });
const make = () => {
  const conv = repo(); const audit = repo(); const chats = chatRepo();
  const registry = new KovaToolRegistry();
  const svc = new KovaDataService(conv as any, audit as any, chats as any, registry);
  return { svc, conv, audit, chats, registry };
};
const okResult = { kind: 'result', result: { status: 'ok', tool: 'member_search', title: 'Members', columns: [], rows: [{ secret: 'x' }], totalRows: 1, truncated: false, args: {} } } as any;

describe('Kova AI data (ES-1198)', () => {
  it('keeps only a one-line note for a result, never its rows', () => {
    const n = replyNote(okResult);
    expect(n.text).toBe('Members - 1 row(s)');
    expect(JSON.stringify(n)).not.toContain('secret');
  });
  it('records a question with the owner and the note', async () => {
    const { svc, conv } = make();
    await svc.record(7, 'find Sharma', okResult);
    expect(conv.insert).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, chatId: '11111111-1111-1111-1111-111111111111', question: 'find Sharma', replyKind: 'result', tool: 'member_search', rowCount: 1 }));
  });
  it('a failed history write never breaks the answer', async () => {
    const { svc, conv } = make();
    conv.insert.mockRejectedValue(new Error('db down'));
    await expect(svc.record(7, 'q', { kind: 'message', text: 'hi' })).resolves.toBeNull();
  });
  it('reads and deletes only the caller\'s own history', async () => {
    const { svc, conv } = make();
    await svc.history(7, 50);
    expect(conv.find).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 7 } }));
    await svc.deleteMine(7);
    expect(conv.delete).toHaveBeenCalledWith({ userId: 7 });
    await svc.deleteMine(7, '12');
    expect(conv.delete).toHaveBeenLastCalledWith({ userId: 7, id: '12' });
    conv.delete.mockClear();
    expect(await svc.deleteMine(7, '1 OR 1=1')).toBe(0);
    expect(conv.delete).not.toHaveBeenCalled();
  });
  it('writes audit entries from the registry without question text', async () => {
    const { svc, audit, registry } = make();
    await svc.onModuleInit();
    (registry as any).auditListeners.forEach((l: any) => l({ at: new Date().toISOString(), userId: 7, tool: 'member_search', args: { query: 'Sharma' }, status: 'ok', rowCount: 3, durationMs: 5 }));
    await new Promise((r) => setImmediate(r));
    expect(audit.insert).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, tool: 'member_search', rowCount: 3 }));
    expect(Object.keys(audit.insert.mock.calls[0][0])).not.toContain('question');
  });
  it('cleans history after the keep time (3 days by default) and audit after 2 years', async () => {
    const { svc, conv, audit } = make();
    const now = new Date('2027-01-01T00:00:00Z');
    await svc.cleanup(now);
    const c = conv.delete.mock.calls[0][0].createdAt.value as Date;
    const a = audit.delete.mock.calls[0][0].at.value as Date;
    expect(Math.round((now.getTime() - c.getTime()) / 86400000)).toBe(KOVA_HISTORY_DAYS);
    expect(Math.round((now.getTime() - a.getTime()) / 86400000)).toBe(KOVA_AUDIT_DAYS);
  });
  it('the backup switch is OFF by default and only conversations are ever excluded', async () => {
    setKeepKovaConversationsInBackup(false);
    expect(kovaConversationsDumpArg()).toBe('--exclude-table-data="kova_conversations" --exclude-table-data="kova_chats"');
    expect(kovaConversationsDumpArg()).not.toContain('kova_audit');
    const { svc, conv } = make();
    await svc.setBackupSwitch(true);
    expect(conv.query).toHaveBeenCalledWith(expect.stringContaining('system_settings'), ['kova_backup_conversations', 'true']);
    expect(kovaConversationsDumpArg()).toBe('');
    setKeepKovaConversationsInBackup(false);
  });


  describe('keep time (days)', () => {
    it('is 3 days unless the administrator saved another whole number from 1 to 365', async () => {
      const { svc, conv } = make();
      expect(KOVA_HISTORY_DAYS).toBe(3);
      expect(await svc.historyDays()).toBe(3);
      conv.query.mockResolvedValueOnce([{ value: '14' }]);
      expect(await svc.historyDays()).toBe(14);
      for (const bad of ['0', '400', 'abc', '2.5', '']) { conv.query.mockResolvedValueOnce([{ value: bad }]); expect(await svc.historyDays()).toBe(3); }
      conv.query.mockRejectedValueOnce(new Error('db down'));
      expect(await svc.historyDays()).toBe(3);
    });
    it('saves a valid number and cleans at once; rejects the rest without saving', async () => {
      const { svc, conv } = make();
      expect(await svc.setHistoryDays(7)).toBe(7);
      expect(conv.query).toHaveBeenCalledWith(expect.stringContaining('system_settings'), ['kova_history_days', '7']);
      expect(conv.delete).toHaveBeenCalled();
      conv.query.mockClear(); conv.delete.mockClear();
      for (const bad of [0, 366, 1.5, NaN, -3]) expect(await svc.setHistoryDays(bad as number)).toBeNull();
      expect(conv.query).not.toHaveBeenCalled();
      expect(conv.delete).not.toHaveBeenCalled();
    });
    it('the clean-up uses the saved days and never touches the logs', async () => {
      const { svc, conv } = make();
      conv.query.mockResolvedValueOnce([{ value: '10' }]);
      const now = new Date('2027-01-31T00:00:00Z');
      await svc.cleanup(now);
      const c = conv.delete.mock.calls[0][0].createdAt.value as Date;
      expect(Math.round((now.getTime() - c.getTime()) / 86400000)).toBe(10);
      const sql = conv.query.mock.calls.map((x: any[]) => String(x[0])).join(' ');
      expect(sql).not.toContain('ai_chat_logs');
    });
  });

  describe('chats (chat list)', () => {
    const CHAT = '22222222-2222-2222-2222-222222222222';
    it('the first question starts a chat titled by the question', async () => {
      const { svc, chats } = make();
      const id = await svc.record(7, '  Detail ledger   of member 610031521 ', okResult);
      expect(chats.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, title: 'Detail ledger of member 610031521' }));
      expect(id).toBe('11111111-1111-1111-1111-111111111111');
    });
    it('a later question goes into the same chat when it is the caller\'s own', async () => {
      const { svc, chats, conv } = make();
      chats.findOne.mockResolvedValue({ id: CHAT, userId: 7 });
      expect(await svc.record(7, 'next', okResult, CHAT)).toBe(CHAT);
      expect(chats.save).not.toHaveBeenCalled();
      expect(conv.insert).toHaveBeenCalledWith(expect.objectContaining({ chatId: CHAT }));
    });
    it('someone else\'s chat id never receives my question: a new chat is made', async () => {
      const { svc, chats } = make();
      chats.findOne.mockResolvedValue(null);
      await svc.record(7, 'q', okResult, CHAT);
      expect(chats.findOne).toHaveBeenCalledWith({ where: { id: CHAT, userId: 7 } });
      expect(chats.save).toHaveBeenCalled();
    });
    it('reads, renames and deletes only my own chat and refuses odd ids', async () => {
      const { svc, chats, conv } = make();
      expect(await svc.chatMessages(7, 'x; drop table')).toBeNull();
      chats.findOne.mockResolvedValue(null);
      expect(await svc.chatMessages(7, CHAT)).toBeNull();
      expect(await svc.renameChat(7, CHAT, '   ')).toBe(false);
      await svc.renameChat(7, CHAT, '  New   name ');
      expect(chats.update).toHaveBeenCalledWith({ id: CHAT, userId: 7 }, { title: 'New name' });
      await svc.deleteChat(7, CHAT);
      expect(chats.delete).toHaveBeenCalledWith({ id: CHAT, userId: 7 });
      expect(conv.delete).toHaveBeenCalledWith({ userId: 7, chatId: CHAT });
    });
    it('a help answer is saved as a short note in the chat', async () => {
      const { svc, conv } = make();
      await svc.recordHelp(7, 'How do I reverse?', 'Open Reverse Voucher...');
      expect(conv.insert).toHaveBeenCalledWith(expect.objectContaining({ replyKind: 'message', replyText: 'Open Reverse Voucher...' }));
    });
  });
});

describe('the Source line survives a reload (written answers)', () => {
  it('adds the guides after the answer, keeps an empty list as "none found" and adds nothing when unknown', () => {
    expect(withSources('Steps', [{ title: 'Day-End documentation', heading: 'Guide' }, { title: 'B' }])).toBe('Steps\n\n⟦sources⟧Day-End documentation › Guide ; B');
    expect(withSources('Steps', [])).toBe('Steps\n\n⟦sources⟧');
    expect(withSources('Steps')).toBe('Steps');
  });
  it('stays inside the 2000 character note and an answer cannot fake the marker', () => {
    const long = withSources('x'.repeat(5000), [{ title: 'T', heading: 'H' }]);
    expect(long.length).toBeLessThanOrEqual(2000);
    expect(long.endsWith('⟦sources⟧T › H')).toBe(true);
    expect(withSources('a ⟦sources⟧ b')).toBe('a  b');
  });
  it('recordHelp saves the sources with the note', async () => {
    const { svc, conv } = make();
    await svc.recordHelp(7, 'q', 'answer', null, [{ title: 'Doc', heading: 'H' }]);
    expect(conv.insert).toHaveBeenCalledWith(expect.objectContaining({ replyText: 'answer\n\n⟦sources⟧Doc › H' }));
  });
});
