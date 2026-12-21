import * as fs from 'fs';
import * as path from 'path';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';
import { KovaAgentService } from '../../../src/modules/ai-chat/tools/kova-agent.service';
import { KOVA_ROW_CAP, KovaNeedsInput, KovaTool } from '../../../src/modules/ai-chat/tools/kova-tool.types';

function fakeTool(over: Partial<KovaTool> = {}): KovaTool {
  return {
    name: 'fake_ledger',
    group: 'statements',
    description: 'fake',
    parameters: {
      memberNumber: { type: 'string', description: 'member number', pattern: '^\\d{4,12}$', fromUserText: true },
      format: { type: 'string', description: 'file format', enum: ['csv', 'xlsx'] },
    },
    required: ['memberNumber'],
    requiredActions: ['MEMBER_LEDGER'],
    readOnly: true,
    source: { service: 'FakeService', method: 'get', http: 'GET' },
    run: async (args) => ({ title: 't', columns: [{ key: 'a', label: 'A' }], rows: [{ a: args.memberNumber }] }),
    ...over,
  };
}

const ctx = (userText: string) => ({ userId: 7, username: 'u', userText });

describe('KovaToolRegistry (ES-1181)', () => {
  let reg: KovaToolRegistry;
  beforeEach(() => {
    reg = new KovaToolRegistry();
  });

  describe('registration is read-only only', () => {
    it('accepts a GET read tool', () => {
      expect(() => reg.register(fakeTool())).not.toThrow();
    });
    it('refuses a tool that is not read-only', () => {
      expect(() => reg.register(fakeTool({ readOnly: false as any }))).toThrow(/read-only/);
    });
    it('refuses a tool that wraps anything but GET', () => {
      expect(() => reg.register(fakeTool({ source: { service: 'X', method: 'y', http: 'POST' as any } }))).toThrow(/GET/);
    });
    it('refuses bad names and duplicates', () => {
      expect(() => reg.register(fakeTool({ name: 'Bad Name' }))).toThrow(/snake_case/);
      reg.register(fakeTool());
      expect(() => reg.register(fakeTool())).toThrow(/already registered/);
    });
    it('refuses a required parameter that does not exist', () => {
      expect(() => reg.register(fakeTool({ required: ['nope'] }))).toThrow(/not a parameter/);
    });
  });

  describe('rights', () => {
    beforeEach(() => reg.register(fakeTool()));
    it('denies a person without the window right', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('ledger of 610031521'), ['LOAN_POSITION']);
      expect(r.status).toBe('denied');
    });
    it('allows a person who holds any one required action', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('ledger of 610031521'), ['MEMBER_LEDGER']);
      expect(r.status).toBe('ok');
    });
    it('an answer carries its proof: the read-only service it came from and when', async () => {
      const r: any = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      expect(r.source).toEqual({ service: 'FakeService', method: 'get', at: expect.any(String) });
      expect(Number.isNaN(new Date(r.source.at).getTime())).toBe(false);
    });
    it('allows an unrestricted level (null)', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      expect(r.status).toBe('ok');
    });
    it('hides tools and groups the person may not use', async () => {
      expect(reg.groupsFor(['LOAN_POSITION'])).toEqual([]);
      // the list the model sees is the same for everybody (prompt cache); the right is checked when the tool runs
      expect(reg.definitionsFor(['LOAN_POSITION'], 'statements').map((d) => d.function.name)).toEqual(['fake_ledger']);
      expect((await reg.execute('fake_ledger', { memberNumber: '1' }, ctx('ledger 1'), ['LOAN_POSITION'])).status).toBe('denied');
      expect(reg.groupsFor(['MEMBER_LEDGER']).map((g) => g.group)).toEqual(['statements']);
      expect(reg.definitionsFor(['MEMBER_LEDGER'], 'statements')[0].function.name).toBe('fake_ledger');
    });
    it('an unknown tool is an error, not a crash', async () => {
      const r = await reg.execute('nothing_here', {}, ctx('x'), null);
      expect(r.status).toBe('error');
    });
  });

  describe('argument checks', () => {
    beforeEach(() => reg.register(fakeTool()));
    it('asks for a missing required value', async () => {
      const r = await reg.execute('fake_ledger', {}, ctx('give me the ledger'), null);
      expect(r.status).toBe('needs_input');
    });
    it('treats a value the person never typed as missing (invented by the model)', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: '999999999' }, ctx('give me the ledger of 610031521'), null);
      expect(r.status).toBe('needs_input');
    });
    it('accepts a value typed with spaces or dashes', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('ledger of 610-031-521'), null);
      expect(r.status).toBe('ok');
    });
    it('rejects a value that does not match the pattern', async () => {
      const r = await reg.execute('fake_ledger', { memberNumber: "6100'; DROP TABLE x" }, ctx("6100'; DROP TABLE x"), null);
      expect(r.status).toBe('needs_input');
    });
    it('drops unknown keys and bad optional values instead of passing them on', async () => {
      const r = await reg.execute(
        'fake_ledger',
        { memberNumber: '610031521', format: 'exe', injected: 'yes' },
        ctx('csv of 610031521'),
        null,
      );
      expect(r.status).toBe('ok');
      if (r.status === 'ok') expect(r.args).toEqual({ memberNumber: '610031521' });
    });
    it('turns KovaNeedsInput from a tool into a question', async () => {
      reg = new KovaToolRegistry();
      reg.register(
        fakeTool({
          run: async () => {
            throw new KovaNeedsInput('fromDate', 'Which period?');
          },
        }),
      );
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      expect(r).toMatchObject({ status: 'needs_input', missing: [{ param: 'fromDate', question: 'Which period?' }] });
    });
    it('does not leak internal error text', async () => {
      reg = new KovaToolRegistry();
      reg.register(fakeTool({ run: async () => { throw new Error('relation "secret_table" does not exist'); } }));
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      expect(r.status).toBe('error');
      if (r.status === 'error') expect(r.message).not.toMatch(/secret_table/);
    });
  });

  describe('row cap and audit', () => {
    it('caps rows at KOVA_ROW_CAP and reports truncation', async () => {
      reg.register(
        fakeTool({
          run: async () => ({ title: 't', columns: [], rows: Array.from({ length: KOVA_ROW_CAP + 10 }, (_, i) => ({ i })) }),
        }),
      );
      const r = await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      expect(r.status).toBe('ok');
      if (r.status === 'ok') {
        expect(r.rows).toHaveLength(KOVA_ROW_CAP);
        expect(r.totalRows).toBe(KOVA_ROW_CAP + 10);
        expect(r.truncated).toBe(true);
      }
    });
    it('writes one audit entry per call without row data', async () => {
      reg.register(fakeTool());
      const entries: any[] = [];
      reg.onAudit((e) => entries.push(e));
      await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), null);
      await reg.execute('fake_ledger', { memberNumber: '610031521' }, ctx('610031521'), ['LOAN_POSITION']);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ tool: 'fake_ledger', status: 'ok', rowCount: 1, userId: 7 });
      expect(entries[1]).toMatchObject({ status: 'denied', rowCount: 0 });
      expect(JSON.stringify(entries[0])).not.toMatch(/"rows"/);
    });
  });

  describe('the tools folder can only read', () => {
    it('contains no write calls', () => {
      const dir = path.join(__dirname, '../../../src/modules/ai-chat/tools');
      const forbidden = /\.(save|insert|update|delete|remove|softDelete|softRemove|upsert|create)\s*\(|\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|DROP\s+TABLE)\b/i;
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.includes('registry') && !x.includes('agent') && !x.includes('types'))) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        expect({ file: f, hit: forbidden.exec(src)?.[0] ?? null }).toEqual({ file: f, hit: null });
      }
    });
  });
});

describe('KovaAgentService two-step routing (ES-1181)', () => {
  const config: any = {
    get: (k: string) => ({ LOCAL_AI_ENABLED: 'true', LOCAL_AI_URL: 'http://localhost:11434', LOCAL_AI_MODEL: 'test-model' } as any)[k],
  };
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function modelSays(...calls: Array<{ name?: string; args?: any; content?: string }>) {
    let i = 0;
    global.fetch = jest.fn(async () => {
      const c = calls[Math.min(i++, calls.length - 1)];
      const message = c.name
        ? { tool_calls: [{ function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }] }
        : { content: c.content ?? '' };
      return { ok: true, json: async () => ({ choices: [{ message }] }) } as any;
    }) as any;
  }

  /** `many` extra tools push the count past the flat limit so the group step is used. */
  function setup(many = 0) {
    const reg = new KovaToolRegistry();
    reg.register(fakeTool());
    reg.register(fakeTool({ name: 'fake_member', group: 'members', requiredActions: ['FIND'] }));
    for (let i = 0; i < many; i++) reg.register(fakeTool({ name: `filler_tool_${i}`, group: 'loans', requiredActions: [] }));
    jest.spyOn(reg, 'allowedActionsOf').mockResolvedValue(null);
    return { reg, agent: new KovaAgentService(reg, config) };
  }

  it('with few tools the model chooses among all of them in ONE step', async () => {
    const { agent } = setup();
    modelSays({ name: 'fake_ledger', args: { memberNumber: '610031521' } });
    const r = await agent.ask('ledger of member 610031521', { userId: 7 });
    expect(r.kind).toBe('result');
    if (r.kind === 'result') expect(r.result.status).toBe('ok');
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(1);
  });

  it('with many tools it picks the group first, then the tool, then runs it through the registry', async () => {
    const { agent } = setup(64);
    modelSays({ content: 'statements' }, { name: 'fake_ledger', args: { memberNumber: '610031521' } });
    const r = await agent.ask('ledger of member 610031521', { userId: 7 });
    expect(r.kind === 'result' && r.result.status).toBe('ok');
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
    // step 2 offered only the tools of the chosen group
    const step2 = JSON.parse((global.fetch as jest.Mock).mock.calls[1][1].body);
    expect(step2.tools.map((t: any) => t.function.name)).toEqual(['fake_ledger']);
  });

  it('stops after the group step when the router says none', async () => {
    const { agent } = setup(64);
    modelSays({ content: 'none' });
    const r = await agent.ask('what is the weather', { userId: 7 });
    expect(r.kind).toBe('message');
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(1);
  });

  it('asks instead of running when the model invents the member number', async () => {
    const { agent } = setup();
    modelSays({ name: 'fake_ledger', args: { memberNumber: '123456789' } });
    const r = await agent.ask('give me the ledger please', { userId: 7 });
    expect(r.kind === 'result' && r.result.status).toBe('needs_input');
  });

  it('answers politely when no tool fits', async () => {
    const { agent } = setup();
    modelSays({ content: 'I cannot help with the weather.' });
    const r = await agent.ask('what is the weather', { userId: 7 });
    expect(r).toEqual({ kind: 'message', text: 'I cannot help with the weather.' });
  });

  it('refuses a tool name the model made up', async () => {
    const { agent } = setup();
    modelSays({ name: 'delete_member', args: { memberNumber: '610031521' } });
    const r = await agent.ask('delete member 610031521', { userId: 7 });
    expect(r.kind).toBe('message');
  });

  it('does nothing when the local model is switched off', async () => {
    const reg = new KovaToolRegistry();
    const agent = new KovaAgentService(reg, { get: () => '' } as any);
    const r = await agent.ask('ledger of 610031521', { userId: 7 });
    expect(r.kind).toBe('message');
  });
});
