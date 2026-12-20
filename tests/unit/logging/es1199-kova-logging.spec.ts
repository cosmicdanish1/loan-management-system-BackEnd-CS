import { SERVICE_DOMAIN_MAP, DOMAIN_FILES } from '../../../src/common/logging/logging.config';
import { isPersonalDataRoute, bodyShape } from '../../../src/common/logging/redact';
import { logDomainActivity } from '../../../src/common/logging/domain-activity';

describe('ES-1199/1200/1201 Kova AI logging', () => {
  it('has an ai domain file and every Kova Logger context goes to it', () => {
    expect(DOMAIN_FILES).toContain('ai');
    for (const ctx of ['AiApi', 'AiChatService', 'KnowledgeService', 'KovaDataService', 'KovaAgentService', 'KovaToolRegistry', 'KovaExportService']) {
      expect((SERVICE_DOMAIN_MAP as Record<string, string>)[ctx]).toBe('ai');
    }
  });

  it('treats /ai-chat as personal data, so only the body shape is logged', () => {
    expect(isPersonalDataRoute('/api/v1/ai-chat/tools/ask')).toBe(true);
    expect(isPersonalDataRoute('/api/v1/ai-chat/kova/chats?x=1')).toBe(true);
    expect(JSON.stringify(bodyShape({ question: '776827923' }))).not.toContain('776827923');
  });

  it('writes a per-call line for /ai-chat through the AiApi context', () => {
    const lines: string[] = [];
    const { Logger } = require('@nestjs/common');
    const spy = jest.spyOn(Logger.prototype, 'log').mockImplementation(((m: string) => { lines.push(String(m)); }) as any);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(((m: string) => { lines.push(String(m)); }) as any);
    logDomainActivity({ method: 'POST', url: '/api/v1/ai-chat/tools/ask', status: 200, duration: 12, user: 'tester' });
    spy.mockRestore(); warn.mockRestore();
    expect(lines.join('\n')).toContain('/api/v1/ai-chat/tools/ask');
  });
});
