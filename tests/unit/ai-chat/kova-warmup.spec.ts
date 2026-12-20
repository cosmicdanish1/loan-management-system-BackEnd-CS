import { KovaAgentService } from '../../../src/modules/ai-chat/tools/kova-agent.service';

const cfg = (o: Record<string, string>) => ({ get: (k: string) => o[k] }) as any;
const defs = [{ type: 'function', function: { name: 'a' } }];
const registry = (list: any[] = defs) => ({ definitionsFor: jest.fn(() => list) }) as any;

describe('Kova AI warm-up (ES-1204)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('sends the real system prompt and the full tool list with a one-word question, once at a time', async () => {
    const bodies: any[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_u: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'hi' } }] }) } as any;
    });
    const reg = registry();
    const agent = new KovaAgentService(reg, cfg({ LOCAL_AI_ENABLED: 'true' }));
    expect(agent.isCold()).toBe(true);
    await Promise.all([agent.warmUp(), agent.warmUp()]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tools).toEqual(defs);
    expect(bodies[0].max_tokens).toBe(1);
    expect(reg.definitionsFor).toHaveBeenCalledWith(null);
    expect(agent.isCold()).toBe(false);
  });

  it('never throws and does nothing when the local AI is off', async () => {
    const f = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
    await expect(new KovaAgentService(registry(), cfg({ LOCAL_AI_ENABLED: 'true' })).warmUp()).resolves.toBeUndefined();
    f.mockClear();
    await new KovaAgentService(registry(), cfg({ LOCAL_AI_ENABLED: 'false' })).warmUp();
    expect(f).not.toHaveBeenCalled();
  });

  it('the tool list is the same text for every user of one kind (so the model keeps its prompt cache)', () => {
    const { KovaToolRegistry } = require('../../../src/modules/ai-chat/tools/kova-tool-registry.service');
    const reg = new KovaToolRegistry();
    const mk = (name: string, adminOnly = false) => ({ name, group: 'members', description: 'd', parameters: { fromDate: { type: 'string', description: 'x' }, kind: { type: 'string', description: 'k' } }, required: [], requiredActions: ['X'], adminOnly, readOnly: true, source: { service: 's', method: 'm', http: 'GET' }, run: async () => ({}) });
    reg.register(mk('zeta')); reg.register(mk('alpha')); reg.register(mk('boss', true));
    const a = JSON.stringify(reg.definitionsFor(['ONE']));
    expect(a).toBe(JSON.stringify(reg.definitionsFor(['TWO', 'THREE'])));
    expect(reg.definitionsFor(['ONE']).map((d: any) => d.function.name)).toEqual(['zeta', 'alpha']); // registration order (sorting A-Z lowered routing 77 -> 72 of 80)
    expect(reg.definitionsFor(null).map((d: any) => d.function.name).sort()).toEqual(['alpha', 'boss', 'zeta']);
    const p = reg.definitionsFor(null)[0].function.parameters.properties;
    expect(p.fromDate.description).toBeUndefined(); // obvious name: the date rule is in the system prompt
    expect(p.kind.description).toBe('k');
  });
});
