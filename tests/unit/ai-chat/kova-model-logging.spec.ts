import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { KovaAgentService } from '../../../src/modules/ai-chat/tools/kova-agent.service';

const cfg = (o: Record<string, string>) => ({ get: (k: string) => o[k] }) as any;
const defs = [{ type: 'function', function: { name: 'member_search' } }];
const registry = () => ({
  allowedActionsOf: jest.fn(async () => ['X']),
  groupsFor: jest.fn(() => [{ group: 'members', description: 'd' }]),
  countFor: jest.fn(() => 1),
  definitionsFor: jest.fn(() => defs),
  execute: jest.fn(async () => ({ status: 'ok' })),
}) as any;
const agent = () => new KovaAgentService(registry(), cfg({ LOCAL_AI_ENABLED: 'true', LOCAL_AI_MODEL: 'qwen2.5:3b' }));
const who = { userId: 1, username: 'ann' };

describe('Kova model-call logging (ES-1205, ES-1206)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs step, model, time and token counts, and never the question text', async () => {
    const lines: string[] = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation(((m: string) => { lines.push(String(m)); }) as any);
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ usage: { prompt_tokens: 345, completion_tokens: 12 }, choices: [{ message: { tool_calls: [{ function: { name: 'member_search', arguments: '{"query":"SECRETNAME"}' } }] } }] }) } as any);
    await agent().ask('find SECRETNAME', who);
    const l = lines.find((x) => x.startsWith('Kova model call:'))!;
    expect(l).toMatch(/step=tool model=qwen2\.5:3b \d+ ms tokens in=345 out=12/);
    expect(lines.join('\n')).not.toContain('SECRETNAME');
  });

  it('engine not reachable: warn with model and reason, and a clear 503 for the user', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    const err: any = await agent().ask('hello there', who).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.message).toMatch(/not reachable/);
    expect(warn.mock.calls[0][0]).toMatch(/model=qwen2\.5:3b .*ECONNREFUSED/);
  });

  it('timeout and missing model give their own messages', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockRejectedValueOnce(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    await expect(agent().ask('hello', who)).rejects.toThrow(/took too long/);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: false, status: 404 } as any);
    await expect(agent().ask('hello', who)).rejects.toThrow(/not installed/);
  });
});
