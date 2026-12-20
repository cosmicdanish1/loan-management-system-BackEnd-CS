import { dropAiChatBodies } from '../../../src/modules/client-logs/client-logs.service';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';

describe('ES-1202 client log keeps no Kova bodies', () => {
  it('drops the request and response body of /ai-chat calls only', () => {
    const d = { requestId: 'r', requestBody: { question: '776827923' }, responseBody: { rows: [1] } };
    const out = dropAiChatBodies('API POST /ai-chat/tools/ask → 201 (800ms)', d);
    expect(JSON.stringify(out)).not.toContain('776827923');
    expect(out.requestId).toBe('r');
    expect(dropAiChatBodies('API POST /members → 201 (8ms)', d)).toBe(d);
  });
});

describe('ES-1203 kova-audit stores the shape of the arguments', () => {
  it('replaces typed text with its length before the line and the table see it', async () => {
    const reg: any = new KovaToolRegistry();
    reg.register({ name: 'member_find', group: 'members', description: 'd', parameters: { query: { type: 'string', description: 'q' } }, required: ['query'], requiredActions: [], adminOnly: false, readOnly: true, source: { service: 's', method: 'm', http: 'GET' }, run: async () => ({ title: 'T', summary: '', columns: [], rows: [] }) });
    const seen: any[] = [];
    reg.onAudit((e: any) => seen.push(e));
    await reg.execute('member_find', { query: 'Sharma' }, { userId: 1, username: 'ann', userText: 'find Sharma' }, ['X']);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0].args)).not.toContain('Sharma');
    expect(seen[0].args).toEqual({ query: '[text:6]' });
  });
});

describe('ES-1207 Kova audit events', () => {
  it('writes an audit line and a service_log row in the ai partition for each Kova action', () => {
    const { AuditLogService } = require('../../../src/common/logging/audit.service');
    const rows: any[] = [];
    const svc = new AuditLogService({ record: jest.fn(async (r: any) => { rows.push(r); }) } as any);
    jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    for (const a of ['KOVA_EXPORT_CREATED', 'KOVA_HISTORY_DELETED', 'KOVA_BACKUP_SWITCH_CHANGED', 'KOVA_KNOWLEDGE_RELOADED', 'KOVA_SETTINGS_CHANGED', 'KOVA_SETUP_ACTION']) svc.log(a, 'ann', 'x');
    expect(rows.map((r) => r.service)).toEqual(Array(6).fill('ai'));
    expect(rows.map((r) => r.action)).toContain('KOVA_EXPORT_CREATED');
  });
});
