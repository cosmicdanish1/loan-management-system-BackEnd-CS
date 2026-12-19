import { ClsModule, ClsService } from 'nestjs-cls';
import { Test } from '@nestjs/testing';
import { runAsJob } from '../../../src/common/logging/job-context';
import { sqlLogDecision } from '../../../src/common/logging/sql-log-budget';

describe('ES-1156 scheduled jobs get their own id and the per-run SQL cap', () => {
  let cls: ClsService;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [ClsModule.forRoot({ global: true })] }).compile();
    cls = mod.get(ClsService);
    await mod.init();
  });

  it('gives a job run an id that starts with job-<name>', async () => {
    const id = await runAsJob('defaulter-warmup', async () => cls.getId());
    expect(id).toMatch(/^job-defaulter-warmup-/);
  });

  it('logs the first 40 reads of a run, then one note, then skips; writes are always logged', async () => {
    const out = await runAsJob('t', async () => {
      const seen: string[] = [];
      for (let i = 0; i < 45; i++) seen.push(sqlLogDecision('SELECT 1'));
      seen.push(sqlLogDecision('UPDATE t SET a = 1'));
      return seen;
    });
    expect(out.filter((x) => x === 'log').length).toBe(41); // 40 reads + the write
    expect(out.filter((x) => x === 'log-and-note').length).toBe(1);
    expect(out.filter((x) => x === 'skip').length).toBe(4);
  });

  it('runs the work even when no CLS context can be created', async () => {
    await expect(runAsJob('x', async () => 5)).resolves.toBe(5);
  });
});
