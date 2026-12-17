import 'reflect-metadata';
import { BadRequestException, HttpException, NotFoundException, ParseArrayPipe, ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LoanEligibilityService } from '../../../src/modules/loan/services-v2/loan-eligibility.service';
import { LoanApplicationService } from '../../../src/modules/loan/services-v2/loan-application.service';
import { assertChatMessages } from '../../../src/modules/ai-chat/ai-chat.controller';
import { NotificationCentreService } from '../../../src/modules/notification-centre/notification-centre.service';
import { NotificationCentreController } from '../../../src/modules/notification-centre/notification-centre.controller';
import { SearchService } from '../../../src/modules/search/search.service';
import { MemberLookupService } from '../../../src/modules/member/services-v2/member-lookup.service';
import { MemberFundsService } from '../../../src/modules/admin/services/member-funds.service';
import { MemberAdminController } from '../../../src/modules/admin/controllers/member-admin.controller';
import { JournalRowDto, CreateJournalVoucherDto } from '../../../src/modules/transaction/dto/journal-transfer.dto';
import { CDDistributionItemDto, PostCDTransactionDto } from '../../../src/modules/transaction/dto/compulsory-deposit.dto';
import { BalanceCorrectionRequestDto, InterestRateUpdateDto } from '../../../src/modules/utility/dto/data-maintenance.dto';
import { OrphanedRecordFixDto } from '../../../src/modules/utility/dto/data-maintenance.dto';
import { UserAnalyticsQueryDto, BulkUserAnalyticsDto } from '../../../src/modules/analytics/dto/user-analytics.dto';
import { LoanSanctionService } from '../../../src/modules/loan/services-v2/loan-sanction.service';

const errs = async (cls: any, plain: any) => (await validate(plainToInstance(cls, plain))).map((e) => e.property);

describe('ES-937 eligibility panel validation', () => {
  const mk = (memberRows: any[] = [{ x: 1 }]) => {
    const s = Object.create(LoanEligibilityService.prototype) as any;
    s.dataSource = { query: jest.fn(async () => memberRows) };
    s.checkEligibility = jest.fn(async () => ({ isEligible: true }));
    return s;
  };
  it('a text member number is a 400 before any query', async () => {
    const s = mk();
    await expect(s.checkEligibilityForPanel('abc', 100, 'RLN')).rejects.toThrow('memberNo must be a number');
    expect(s.dataSource.query).not.toHaveBeenCalled();
  });
  it('a missing or unknown loan type is a 400 (no more "eligible")', async () => {
    for (const t of [undefined, '', 'XYZ']) await expect(mk().checkEligibilityForPanel('5', 99999999, t)).rejects.toThrow(/loanType is required/);
  });
  it('a member that does not exist is a 404', async () => {
    await expect(mk([]).checkEligibilityForPanel('777777777', 100000, 'RLN')).rejects.toThrow(NotFoundException);
  });
  it('a real member and type goes on to the real check with the type upper-cased', async () => {
    const s = mk();
    await expect(s.checkEligibilityForPanel('5', 1000, 'rln', { countSanctionedNotPaid: true })).resolves.toEqual({ isEligible: true });
    expect(s.checkEligibility).toHaveBeenCalledWith('5', 1000, 'RLN', undefined, { countSanctionedNotPaid: true });
  });
});

describe('ES-986 input handling', () => {
  it('AI chat: no messages, bad shape or an empty question are 400s (nothing would be logged)', () => {
    for (const bad of [undefined, [], 'x', [{ role: 'user' }], [{ role: 'user', content: '   ' }], [{ role: 'assistant', content: 'hi' }], [null]]) {
      expect(() => assertChatMessages(bad as any)).toThrow(BadRequestException);
    }
    expect(() => assertChatMessages(new Array(101).fill({ role: 'user', content: 'a' }))).toThrow(/at most 100/);
    expect(() => assertChatMessages([{ role: 'user', content: 'x'.repeat(20001) }])).toThrow(/20000/);
    const good = [{ role: 'user', content: 'What is my balance?' }];
    expect(assertChatMessages(good)).toBe(good);
  });
  it('Journal row amount: 1e15 and 3 decimals are refused, a normal amount passes', async () => {
    expect(await errs(JournalRowDto, { debit: 1e15, credit: 0 })).toContain('debit');
    expect(await errs(JournalRowDto, { debit: 100.555, credit: 0 })).toContain('debit');
    expect(await errs(JournalRowDto, { debit: -5, credit: 0 })).toContain('debit');
    expect(await errs(JournalRowDto, { debit: 1250.5, credit: 0 })).toEqual([]);
  });
  it('Journal voucher rows are capped at 1000', async () => {
    const rows = Array.from({ length: 1001 }, () => ({ debit: 1, credit: 0 }));
    expect(await errs(CreateJournalVoucherDto, { transferType: 'headToHead', narration: 'n', rows })).toContain('rows');
  });
  it('Member funds: an unknown member is 404, a real member with no funds row gets zeros', async () => {
    const mk = (known: any[]) => {
      const s = Object.create(MemberFundsService.prototype) as any;
      s.logger = { log: jest.fn(), warn: jest.fn() };
      s.fundsRepository = { findOne: jest.fn(async () => null), manager: { query: jest.fn(async () => known) } };
      s.latestLoanFigures = jest.fn(async () => ({}));
      return s;
    };
    await expect(mk([]).findByMember(999999999)).rejects.toThrow(NotFoundException);
    expect(await mk([{ '?column?': 1 }]).findByMember(5)).toMatchObject({ memberNo: 5, sharesInstallment: 0 });
  });
  it('Loan Sanction: unknown case is 404; preview refuses a tenure above the card maximum', async () => {
    const quiet = { error: jest.fn(), warn: jest.fn(), log: jest.fn(), debug: jest.fn() };
    const s = Object.create(LoanSanctionService.prototype) as any;
    s.logger = quiet; // Object.create skips the field initialisers
    s.dataSource = { query: jest.fn(async () => []) };
    await expect(s.getLoanDetailsByCaseNo('999999')).rejects.toThrow(NotFoundException);
    const p = Object.create(LoanSanctionService.prototype) as any;
    p.logger = quiet;
    p.dataSource = { query: jest.fn(async (sql: string) => (/FROM loan_pending/.test(sql) ? [{ loantype: 'RLN', app_date: '2026-01-01' }] : [{ max_amt: 1000000, max_inst: 60 }])) };
    await expect(p.previewSanction('1', 100000, 120)).rejects.toThrow(/120 installments is more than the maximum 60/);
    await expect(p.previewSanction('1', 5000000, 12)).rejects.toThrow(/more than the maximum 1000000/);
  });
});

describe('ES-987 Quick Search', () => {
  it('quick-accounts: loan Type is never null and member-number matches are not cut at 5', async () => {
    const calls: string[] = [];
    const s = Object.create(MemberLookupService.prototype) as any;
    s.dataSource = { query: jest.fn(async (sql: string) => { calls.push(sql); return []; }) };
    await s.quickAccounts('900000010');
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("COALESCE(NULLIF(TRIM(l.loantype::text), ''), 'Unknown')");
    for (const c of calls) { expect(c).toContain('LIMIT 50'); expect(c).not.toMatch(/LIMIT 5\b/); }
  });
  it('type=transaction searches ledger vouchers, not loans; type=all no longer lists each loan twice', async () => {
    const sqls: string[] = [];
    const ds: any = { query: jest.fn(async (sql: string) => { sqls.push(sql); return []; }) };
    const s = new SearchService(ds);
    await s.globalSearch('VCH001', 'transaction');
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toMatch(/FROM ledger/); expect(sqls[0]).not.toMatch(/loan_master/);
    expect(ds.query.mock.calls[0][1]).toEqual(['vch001', 50]);
  });
  it('a voucher search matches the voucher exactly and labels the row as a voucher', async () => {
    const ds: any = { query: jest.fn(async () => [{ trans_no: 9, trans_date: '2026-01-02', trans_type: 'CR', trans_amt: 500, receipt_vchr_no: 'VCH001', mbno: 5, narration: 'cash' }]) };
    const r = await new SearchService(ds).globalSearch('VCH001', 'transaction');
    expect(r[0]).toMatchObject({ type: 'transaction', title: 'Voucher VCH001', memberNo: '5' });
  });
});

describe('ES-993 Notification Centre', () => {
  const svc = () => { const s = Object.create(NotificationCentreService.prototype) as any; s.dataSource = { query: jest.fn() }; return s; };
  it('search for % is escaped', async () => {
    const s = svc();
    s.dataSource.query = jest.fn(async (sql: string) => (/count\(\*\)/.test(sql) ? [{ total: 0 }] : []));
    await s.list('u', { search: '%' });
    expect(s.dataSource.query.mock.calls[0][1]).toContain('%\\%%');
  });
  it('back-to-back sync calls run the detector once', async () => {
    const s = svc(); s.doSync = jest.fn(async () => ({ open: 3, resolved: 1 }));
    const a = await s.sync(); const b = await s.sync();
    expect(a).toEqual({ open: 3, resolved: 1 }); expect(b).toEqual(a);
    expect(s.doSync).toHaveBeenCalledTimes(1);
  });
  it('sync runs again once the minimum interval has passed', async () => {
    const s = svc(); s.doSync = jest.fn(async () => ({ open: 1, resolved: 0 }));
    await s.sync(); s.lastSyncResult.at -= NotificationCentreService.SYNC_MIN_INTERVAL_MS + 1; await s.sync();
    expect(s.doSync).toHaveBeenCalledTimes(2);
  });
  it('markUnread of a notification that does not exist is a 404', async () => {
    const s = svc(); s.dataSource.query = jest.fn(async () => []);
    await expect(s.markUnread(99999, 'u')).rejects.toThrow(NotFoundException);
  });
  it('an unknown status is a 400 (it used to be read as OPEN)', async () => {
    const c = new NotificationCentreController({ list: jest.fn() } as any);
    await expect(c.list({ user: { username: 'u' } }, 'zzz', undefined, undefined, undefined, undefined, 50, 0)).rejects.toThrow('status must be open, resolved or all');
    const svcMock: any = { list: jest.fn(async () => ({})) };
    await new NotificationCentreController(svcMock).list({ user: { username: 'u' } }, 'resolved', undefined, undefined, undefined, undefined, 50, 0);
    expect(svcMock.list).toHaveBeenCalled();
  });
});

describe('ES-1022 request validation', () => {
  it('Cd distribution amounts: 3 decimals and absurd sizes are refused', async () => {
    expect(await errs(CDDistributionItemDto, { memberNo: 1, memberName: 'a', currentBalance: 10, postAmount: 10.001 })).toContain('postAmount');
    expect(await errs(CDDistributionItemDto, { memberNo: 1, memberName: 'a', currentBalance: 10, postAmount: 1e13 })).toContain('postAmount');
    expect(await errs(CDDistributionItemDto, { memberNo: 1, memberName: 'a', currentBalance: 10, postAmount: 10.5 })).toEqual([]);
    expect(await errs(PostCDTransactionDto, { incomeHeadCode: 'A', totalAmount: -1, distributions: [] })).toContain('totalAmount');
  });
  it('data-maintenance rate / balance / id-list limits', async () => {
    const base = { rateType: 'loan', effectiveDate: '2026-01-01', applyToExisting: true };
    expect(await errs(InterestRateUpdateDto, { ...base, newRate: 250 })).toContain('newRate');
    expect(await errs(InterestRateUpdateDto, { ...base, newRate: 9.5 })).toEqual([]);
    expect(await errs(InterestRateUpdateDto, { ...base, newRate: 9, accountIds: Array.from({ length: 1001 }, (_, i) => i) })).toContain('accountIds');
    expect(await errs(BalanceCorrectionRequestDto, { accountType: 'loan', accountId: 1, correctedBalance: 1e15, reason: 'x', createAdjustmentEntry: true })).toContain('correctedBalance');
  });
  it('array bodies are validated item by item with ParseArrayPipe', async () => {
    const pipe = new ParseArrayPipe({ items: OrphanedRecordFixDto });
    await expect(pipe.transform([{ recordType: 'loan', recordId: 'x', action: 'bogus' }], { type: 'body' } as any)).rejects.toThrow(BadRequestException);
    await expect(pipe.transform([{ recordType: 'loan', recordId: 5, action: 'delete' }], { type: 'body' } as any)).resolves.toHaveLength(1);
  });
  it('member transfer gives field messages, not "Database Error"', async () => {
    const svc: any = { updateOffice: jest.fn(async () => ({})) };
    const c = new MemberAdminController(svc);
    await expect(c.transferMember({ memberNo: 'x' as any, newOfficeId: '5' })).rejects.toThrow('memberNo must be a number');
    await expect(c.transferMember({ memberNo: 5, newOfficeId: 'abc' })).rejects.toThrow('newOfficeId must be a number');
    await c.transferMember({ memberNo: 5, newOfficeId: '7' });
    expect(svc.updateOffice).toHaveBeenCalledWith(5, '7');
  });
  it('loan application amount: true, [5] and 100.123456 are refused before any database call', async () => {
    const ds: any = { query: jest.fn(async () => []), createQueryRunner: jest.fn() };
    const svc = new LoanApplicationService(ds, {} as any, {} as any, {} as any);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const loanAmount of [true, [5], 100.123456, '100.123', '1e3', '', '-5', NaN]) {
      await expect(svc.saveLoanApplication({ memberNo: '5', loanType: 'Regular', loanAmount, noOfInstallments: 12 })).rejects.toThrow(/Loan amount must be a number/);
    }
    expect(ds.query).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

describe('ES-942 analytics query limits', () => {
  it('limit / offset / user_id are bounded whole numbers', async () => {
    expect(await errs(UserAnalyticsQueryDto, { limit: -5 })).toContain('limit');
    expect(await errs(UserAnalyticsQueryDto, { limit: 5000 })).toContain('limit');
    expect(await errs(UserAnalyticsQueryDto, { user_id: 99999999999999 })).toContain('user_id');
    expect(await errs(UserAnalyticsQueryDto, { offset: -1 })).toContain('offset');
    expect(await errs(UserAnalyticsQueryDto, { limit: 50, offset: 0, user_id: 7 })).toEqual([]);
    expect(await errs(BulkUserAnalyticsDto, { limit: 0 })).toContain('limit');
  });
});
