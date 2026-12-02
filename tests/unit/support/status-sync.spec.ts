import { SupportQueryService, dueStatusSlot, mapJiraStatus, STATUS_CHECK_HOURS } from '../../../src/modules/support/services/support-query.service';

const at = (h: number, m = 0) => new Date(2026, 11, 2, h, m, 0, 0);

describe('mapJiraStatus', () => {
  it('maps the Jira category to the four words', () => {
    expect(mapJiraStatus('To Do', 'new')).toBe('OPEN');
    expect(mapJiraStatus('In Progress', 'indeterminate')).toBe('IN_PROGRESS');
    expect(mapJiraStatus('Testing', 'indeterminate')).toBe('IN_PROGRESS');
    expect(mapJiraStatus('Done', 'done')).toBe('RESOLVED');
    expect(mapJiraStatus('Closed', 'done')).toBe('CLOSED');
    expect(mapJiraStatus("Won't do", 'done')).toBe('CLOSED');
    expect(mapJiraStatus('Whatever', '')).toBe('OPEN');
  });
});

describe('dueStatusSlot: three checks a day, 9 to 6', () => {
  it('has the three slots', () => expect(STATUS_CHECK_HOURS).toEqual([9, 13, 18]));
  it('is not due before 9:00', () => expect(dueStatusSlot(at(8, 59), null)).toBeNull());
  it('is due from 9:00 until something was checked after it', () => {
    expect(dueStatusSlot(at(9, 0), null)).toEqual(at(9));
    expect(dueStatusSlot(at(11, 30), at(8, 0))).toEqual(at(9));
    expect(dueStatusSlot(at(11, 30), at(9, 1))).toBeNull();
  });
  it('gives the second and third slot in turn', () => {
    expect(dueStatusSlot(at(13, 0), at(9, 5))).toEqual(at(13));
    expect(dueStatusSlot(at(13, 40), at(13, 1))).toBeNull();
    expect(dueStatusSlot(at(18, 0), at(13, 5))).toEqual(at(18));
    expect(dueStatusSlot(at(18, 59), at(18, 1))).toBeNull();
  });
  it('catches up a missed slot later the same morning, but never after 18:59', () => {
    expect(dueStatusSlot(at(10, 15), null)).toEqual(at(9));
    expect(dueStatusSlot(at(19, 0), at(13, 5))).toBeNull();
    expect(dueStatusSlot(at(23, 0), null)).toBeNull();
  });
  it('is not satisfied by yesterday', () => {
    expect(dueStatusSlot(at(9, 5), new Date(2026, 11, 1, 18, 5))).toEqual(at(9));
  });
});

function build(openRows: any[], statuses: Record<string, { name: string; category: string } | null | Error>, configured = true) {
  const updates: any[] = [];
  const saved: any[] = [];
  const repo: any = {
    createQueryBuilder: () => ({ select: () => ({ getRawOne: async () => ({ m: null }) }) }),
    find: jest.fn(async () => openRows),
    update: jest.fn(async (id: number, patch: any) => { updates.push({ id, ...patch }); }),
  };
  const jira: any = {
    isConfigured: () => configured,
    getIssueStatus: jest.fn(async (k: string) => { const v = statuses[k]; if (v instanceof Error) throw v; return v ?? null; }),
  };
  const history: any = { create: (x: any) => x, save: jest.fn(async (x: any) => { saved.push(x); return x; }) };
  const svc = new SupportQueryService(repo, jira, {} as any, {} as any, {} as any, history);
  return { svc, repo, jira, updates, saved };
}

describe('checkStatuses', () => {
  const open = (id: number, key: string | null, status = 'OPEN', name: string | null = null) => ({ id, jiraKey: key, status, jiraStatusName: name });

  it('asks Jira only about open tickets and records each move in the history', async () => {
    const { svc, jira, updates, saved } = build(
      [open(1, 'SPT-1'), open(2, 'SPT-2', 'IN_PROGRESS', 'In Progress')],
      { 'SPT-1': { name: 'In Progress', category: 'indeterminate' }, 'SPT-2': { name: 'In Progress', category: 'indeterminate' } },
    );
    const changed = await svc.checkStatuses(at(9, 10));
    expect(jira.getIssueStatus).toHaveBeenCalledTimes(2);
    expect(changed).toBe(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ queryId: 1, status: 'IN_PROGRESS', jiraStatusName: 'In Progress', source: 'JIRA' });
    expect(updates.find((u) => u.id === 1)).toMatchObject({ status: 'IN_PROGRESS', jiraStatusName: 'In Progress' });
    expect(updates.find((u) => u.id === 2).statusCheckedAt).toEqual(at(9, 10));
  });

  it('keeps a done ticket as Resolved and the Jira word beside it', async () => {
    const { svc, saved } = build([open(3, 'SPT-3')], { 'SPT-3': { name: 'Done', category: 'done' } });
    await svc.checkStatuses(at(13, 2));
    expect(saved[0]).toMatchObject({ status: 'RESOLVED', jiraStatusName: 'Done' });
  });

  it('does not call Jira at all when no ticket is open, and does not ask again in that slot', async () => {
    const { svc, jira, repo } = build([], {});
    expect(await svc.checkStatuses(at(9, 5))).toBe(0);
    expect(await svc.checkStatuses(at(9, 10))).toBe(0);
    expect(jira.getIssueStatus).not.toHaveBeenCalled();
    expect(repo.find).toHaveBeenCalledTimes(1);
  });

  it('does nothing outside the slots or when Jira is not set up', async () => {
    const a = build([open(1, 'SPT-1')], {});
    expect(await a.svc.checkStatuses(at(8, 30))).toBe(0);
    expect(await a.svc.checkStatuses(at(19, 30))).toBe(0);
    expect(a.repo.find).not.toHaveBeenCalled();
    const b = build([open(1, 'SPT-1')], {}, false);
    expect(await b.svc.checkStatuses(at(9, 30))).toBe(0);
    expect(b.repo.find).not.toHaveBeenCalled();
  });

  it('skips tickets that have no Jira key and survives one failing lookup', async () => {
    const { svc, jira, saved } = build(
      [open(1, null), open(2, 'SPT-2'), open(3, 'SPT-3')],
      { 'SPT-2': new Error('Jira 500'), 'SPT-3': { name: 'In Progress', category: 'indeterminate' } },
    );
    const changed = await svc.checkStatuses(at(9, 20));
    expect(jira.getIssueStatus).toHaveBeenCalledTimes(2);
    expect(changed).toBe(1);
    expect(saved[0].queryId).toBe(3);
  });

  it('records no history row when nothing moved', async () => {
    const { svc, saved } = build([open(1, 'SPT-1', 'OPEN', 'To Do')], { 'SPT-1': { name: 'To Do', category: 'new' } });
    expect(await svc.checkStatuses(at(9, 20))).toBe(0);
    expect(saved).toHaveLength(0);
  });
});
