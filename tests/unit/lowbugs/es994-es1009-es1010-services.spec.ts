import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { of, throwError, lastValueFrom } from 'rxjs';
import { SupportQueryService } from '../../../src/modules/support/services/support-query.service';
import { toJiraLabel, queryLabel } from '../../../src/modules/support/services/jira-client.service';
import { looksLikeImage, assertUploadIsImage, RemoveUploadOnErrorInterceptor } from '../../../src/modules/support/upload-cleanup';
import { CastCategoryService } from '../../../src/modules/admin/services/cast-category.service';
import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';
import { CashBookReportsService } from '../../../src/modules/report/services-v2/cash-book-reports.service';
import { SearchService } from '../../../src/modules/search/search.service';
import { NotificationController } from '../../../src/modules/notification/controllers/notification.controller';
import { closingFilterMatches } from '../../../src/modules/rd/services/rd-financial-year-closing.service';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

describe('ES-994 Support Desk to Jira', () => {
  function build(over: any = {}) {
    const row: any = {
      id: 12, subject: 'S', description: 'A long enough description', module: 'Loan Sanction', queryType: 'BUG', priority: 'HIGH',
      reporterUsername: 'clerk', reporterRole: 'clerk', jiraStatus: 'PENDING', jiraAttempts: 0, jiraKey: null,
      telegramStatus: 'SENT', telegramAttempts: 0, screenshotPath: null, createdAt: new Date(), ...over,
    };
    const repo: any = {
      findOne: jest.fn(async () => ({ ...row })),
      update: jest.fn(async (_id: number, patch: any) => { Object.assign(row, patch); }),
      find: jest.fn(async () => []),
    };
    const jira: any = {
      isConfigured: () => true,
      findIssueByQueryLabel: jest.fn(async () => null),
      createIssue: jest.fn(async () => 'ES-100'),
      attachFile: jest.fn(async () => undefined),
    };
    const svc = new SupportQueryService(repo, jira, { isConfigured: () => true, send: jest.fn() } as any,
      { flag: () => true, isEnabled: () => true } as any, { send: jest.fn() } as any);
    return { svc, repo, jira, row };
  }

  it('a failed screenshot attach keeps the ticket FAILED (retryable) and keeps the Jira key', async () => {
    const { svc, jira, row } = build({ screenshotPath: '/x/shot.png' });
    jira.attachFile.mockRejectedValue(new Error('Jira attachment 500'));
    await (svc as any).deliver(12);
    expect(row.jiraStatus).toBe('FAILED');
    expect(row.jiraAttempts).toBe(1);
    expect(row.jiraKey).toBe('ES-100');
    expect(row.jiraError).toContain('attachment');
  });

  it('the retry does not create a second ticket, only attaches again, then marks SENT', async () => {
    const { svc, jira, row } = build({ screenshotPath: '/x/shot.png', jiraStatus: 'FAILED', jiraAttempts: 1, jiraKey: 'ES-100' });
    await (svc as any).deliver(12);
    expect(jira.createIssue).not.toHaveBeenCalled();
    expect(jira.attachFile).toHaveBeenCalledWith('ES-100', '/x/shot.png');
    expect(row.jiraStatus).toBe('SENT');
  });

  it('looks for an existing ticket (by its sq-<id> label) before creating one, and reuses it', async () => {
    const { svc, jira, row } = build();
    jira.findIssueByQueryLabel.mockResolvedValue('ES-77');
    await (svc as any).deliver(12);
    // an ordinary query names no Jira project (the default one is searched); only a staff phone report does (ES-1269)
    expect(jira.findIssueByQueryLabel).toHaveBeenCalledTimes(1);
    const [queryId, project] = jira.findIssueByQueryLabel.mock.calls[0] as any[];
    expect(queryId).toBe(12); expect(project).toBeUndefined();
    expect(jira.createIssue).not.toHaveBeenCalled();
    expect(row.jiraKey).toBe('ES-77');
    expect(row.jiraStatus).toBe('SENT');
  });

  it('creates the ticket with the sq-<id> label and a clean module label', async () => {
    const { svc, jira } = build({ module: 'Loan / Sanction (v2)' });
    await (svc as any).deliver(12);
    const labels = jira.createIssue.mock.calls[0][0].labels;
    expect(labels).toContain('sq-12');
    expect(labels).toContain('Loan-Sanction-v2');
    expect(labels.every((l: string) => !/\s/.test(l))).toBe(true);
  });

  it('when Jira cannot be asked, nothing is created (so no duplicate) and the query stays retryable', async () => {
    const { svc, jira, row } = build();
    jira.findIssueByQueryLabel.mockRejectedValue(new Error('timeout'));
    await (svc as any).deliver(12);
    expect(jira.createIssue).not.toHaveBeenCalled();
    expect(row.jiraStatus).toBe('FAILED');
  });

  it('toJiraLabel removes spaces and characters Jira rejects', () => {
    expect(toJiraLabel('Loan Sanction')).toBe('Loan-Sanction');
    expect(toJiraLabel('  a/b\\c "d" ')).toBe('a-b-c-d');
    expect(toJiraLabel('!!!')).toBe('');
    expect(toJiraLabel('x'.repeat(300)).length).toBeLessThanOrEqual(100);
    expect(queryLabel(5)).toBe('sq-5');
  });

  describe('listAll', () => {
    it('refuses an unknown status instead of answering an empty 200', () => {
      const { svc } = build();
      expect(() => svc.listAll('abc')).toThrow(BadRequestException);
    });
    it('accepts a known status in any case, with paging', async () => {
      const { svc, repo } = build();
      await svc.listAll('open', 50, 100);
      expect(repo.find).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'OPEN' }, take: 50, skip: 100 }));
    });
    it.each([[0, 0], [501, 0], [10, -1], [1.5, 0]])('refuses limit=%p offset=%p', (limit, offset) => {
      const { svc } = build();
      expect(() => svc.listAll(undefined, limit as number, offset as number)).toThrow(BadRequestException);
    });
  });

  describe('uploads', () => {
    it('recognises real PNG and JPEG bytes only', () => {
      expect(looksLikeImage(PNG)).toBe(true);
      expect(looksLikeImage(JPG)).toBe(true);
      expect(looksLikeImage(Buffer.from('<html>not an image</html>'))).toBe(false);
      expect(looksLikeImage(Buffer.alloc(0))).toBe(false);
    });
    it('a file that is not an image is refused and deleted', async () => {
      const p = join(tmpdir(), `es994-${Date.now()}.png`);
      await fs.writeFile(p, 'MZ this is an exe');
      await expect(assertUploadIsImage(p)).rejects.toThrow(BadRequestException);
      await expect(fs.access(p)).rejects.toBeTruthy();
    });
    it('a real image is kept', async () => {
      const p = join(tmpdir(), `es994-ok-${Date.now()}.png`);
      await fs.writeFile(p, PNG);
      await expect(assertUploadIsImage(p)).resolves.toBeUndefined();
      await fs.unlink(p);
    });
    it('a refused request deletes the file multer already saved, and the error still reaches the caller', async () => {
      const p = join(tmpdir(), `es994-orphan-${Date.now()}.png`);
      await fs.writeFile(p, PNG);
      const ctx: any = { switchToHttp: () => ({ getRequest: () => ({ file: { path: p } }) }) };
      const err = new BadRequestException('subject too short');
      const out = new RemoveUploadOnErrorInterceptor().intercept(ctx, { handle: () => throwError(() => err) } as any);
      await expect(lastValueFrom(out)).rejects.toBe(err);
      await expect(fs.access(p)).rejects.toBeTruthy();
    });
    it('a successful request keeps the file', async () => {
      const p = join(tmpdir(), `es994-keep-${Date.now()}.png`);
      await fs.writeFile(p, PNG);
      const ctx: any = { switchToHttp: () => ({ getRequest: () => ({ file: { path: p } }) }) };
      const out = new RemoveUploadOnErrorInterceptor().intercept(ctx, { handle: () => of('ok') } as any);
      await expect(lastValueFrom(out)).resolves.toBe('ok');
      await expect(fs.access(p)).resolves.toBeUndefined();
      await fs.unlink(p);
    });
  });
});

describe('ES-1009 cast category delete', () => {
  const build = (usedBy: number, found = true) => {
    const repo: any = {
      findOne: jest.fn(async () => (found ? { id: 3, name: 'OBC' } : null)),
      delete: jest.fn(async () => ({ affected: 1 })),
      manager: { query: jest.fn(async () => [{ n: usedBy }]) },
    };
    return { svc: new CastCategoryService(repo), repo };
  };
  it('refuses to delete a category members still use, and deletes nothing', async () => {
    const { svc, repo } = build(24);
    await expect(svc.remove(3)).rejects.toThrow(ConflictException);
    expect(repo.delete).not.toHaveBeenCalled();
    expect(repo.manager.query.mock.calls[0][1]).toEqual(['OBC']);
  });
  it('deletes an unused category', async () => {
    const { svc, repo } = build(0);
    await svc.remove(3);
    expect(repo.delete).toHaveBeenCalledWith(3);
  });
  it('404 for an unknown category', async () => {
    const { svc } = build(0, false);
    await expect(svc.remove(9)).rejects.toThrow(NotFoundException);
  });
});

describe('ES-1009 surety register hides closed loans', () => {
  const run = async (dto: any) => {
    const query = jest.fn(async () => [{ member_no: 1, member_name: 'A', loan_no: 5, loan_type: 'RLN', loan_amount: '1000', surety_mbno: 2, surety_name: 'B', surety2_mbno: 0, outstanding_balance: '0', loan_status: 'Closed' }]);
    const svc = new LoanReportsService({ query } as any, {} as any);
    const rows = await svc.getSuretyRegister(dto);
    return { sql: String((query.mock.calls as any[]).map((c) => c[0]).join('\n')), rows };
  };
  it('by default leaves out loans whose balance is zero, but keeps not-yet-disbursed ones', async () => {
    const { sql } = await run({});
    expect(sql).toContain('lm.loancaseno IS NULL OR COALESCE(lm.balance, 0) > 0');
  });
  it('includeClosed brings them back', async () => {
    const { sql } = await run({ includeClosed: 'true' });
    expect(sql).not.toContain('lm.loancaseno IS NULL OR');
  });
  it('every row says Running / Not disbursed / Closed', async () => {
    const { rows } = await run({ includeClosed: true });
    expect(rows[0].loanStatus).toBe('Closed');
  });
});

describe('ES-1009 detail ledger sends the opening balance', () => {
  it('returns openingBalance = net DR-CR before the From date, and the first running balance includes it', async () => {
    const query = jest.fn(async (sql: string) => {
      if (/FROM headmaster/.test(sql)) return [{ head_name: 'CASH' }];
      if (/COUNT\(\*\)/.test(sql)) return [{ count: '1' }];
      if (/trans_date::date < /.test(sql)) return [{ balance: '-229821.09' }];
      return [{ trans_date: '2026-08-20', voucher_no: 'V1', narration: 'n', trans_type: 'DR', amount: '100' }];
    });
    const res: any = await new CashBookReportsService({ query } as any).getDetailLedger({ head_code: 'A1001', from_date: '2026-08-20', to_date: '2026-08-25' });
    expect(res.openingBalance).toBeCloseTo(-229821.09, 2);
    expect(res.transactions[0].balance).toBeCloseTo(-229821.09 + res.transactions[0].debit - res.transactions[0].credit, 2);
  });
});

describe('ES-1010 global search wildcards', () => {
  const seen = async (q: string, type = 'member') => {
    const query = jest.fn(async () => []);
    await new SearchService({ query } as any).globalSearch(q, type, 10);
    return (query.mock.calls as any[]).map((c) => c[1]?.[0]).filter((p) => typeof p === 'string');
  };
  it.each([['%', '%\\%%'], ['_', '%\\_%'], ['100%', '%100\\%%'], ['a\\b', '%a\\\\b%']])('escapes %p', async (typed, pattern) => {
    expect(await seen(typed)).toContain(pattern);
  });
  it('leaves a normal name alone and lower-cases it', async () => {
    expect(await seen('Sharma')).toContain('%sharma%');
  });
});

describe('ES-1010 notification history offset', () => {
  const make = () => {
    const service: any = { getHistory: jest.fn(async () => []) };
    return { c: new NotificationController(service), service };
  };
  it('defaults to offset 0 and passes a valid offset', async () => {
    const { c, service } = make();
    await c.getHistory('500');
    expect(service.getHistory).toHaveBeenLastCalledWith(500, 0);
    await c.getHistory('500', '500');
    expect(service.getHistory).toHaveBeenLastCalledWith(500, 500);
  });
  it.each(['-1', 'abc', '1.5'])('refuses offset %p', async (o) => {
    const { c } = make();
    await expect(c.getHistory('10', o)).rejects.toThrow(BadRequestException);
  });
});

describe('ES-1008 RD/CD closing groups', () => {
  const m = (source: string, needsDecision = false): any => ({ decision: { source, needsDecision } });
  it('needs / decided / regular / all are defined once for the list and the counts', () => {
    expect(closingFilterMatches('needs', m('DEFAULT', true))).toBe(true);
    expect(closingFilterMatches('needs', m('AUTO', false))).toBe(false);
    expect(closingFilterMatches('decided', m('SAVED'))).toBe(true);
    expect(closingFilterMatches('decided', m('AUTO'))).toBe(false);
    expect(closingFilterMatches('regular', m('AUTO'))).toBe(true);
    expect(closingFilterMatches('all', m('DEFAULT'))).toBe(true);
  });
});
