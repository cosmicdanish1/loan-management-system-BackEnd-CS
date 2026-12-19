import { KovaMoreTools } from '../../../src/modules/ai-chat/tools/more-tools';
import { tableFrom } from '../../../src/modules/ai-chat/tools/statement-tools';
import { KovaToolRegistry } from '../../../src/modules/ai-chat/tools/kova-tool-registry.service';
import { SystemUpdateModule } from '../../../src/modules/system-update/system-update.module';
import { MemberV2Module } from '../../../src/modules/member/member-v2.module';
import { DayBookModule } from '../../../src/modules/daybook/daybook.module';
import { AdminModule } from '../../../src/modules/admin/admin.module';
import { ReportV2Module } from '../../../src/modules/report/report-v2.module';
import { LoanV2Module } from '../../../src/modules/loan/loan-v2.module';

const ctx: any = { username: 'ann', allowed: null };
const exported = (m: any): string[] => (Reflect.getMetadata('exports', m) || []).map((x: any) => x?.name);

describe('Kova last-batch tools', () => {
  const deposits: any = { getPassBookPrinting: jest.fn().mockResolvedValue({ rows: [{ date: '2026-12-01', credit: 5 }] }) };
  const ledger: any = { getBankDetailLedger: jest.fn().mockResolvedValue({ rows: [{ amount: 1 }] }) };
  const utility: any = { getRecoveryDetails: jest.fn().mockResolvedValue({ totalDemand: 100, recovered: 100, note: { a: 1 } }) };
  const repayment: any = { calculateEarlyClosure: jest.fn().mockResolvedValue({ principal: 1000.456, interest: 10, rows: [1] }) };
  const hold: any = { assertClosureDateAllowed: jest.fn().mockResolvedValue(undefined), defaultClosureDate: jest.fn().mockResolvedValue(new Date(2026, 11, 19)) };
  const day: any = { getDayBookSBReport: jest.fn().mockResolvedValue({ entries: [{ amount: 3 }] }) };
  const members: any = { findAll: jest.fn().mockResolvedValue({ data: [{ mbno: 1, f_name: 'A' }], total: 250 }) };
  const users: any = { findAllUsers: jest.fn().mockResolvedValue({ users: [{ username: 'ann', passwordHash: 'x', token: 'y', isActive: true }], total: 1 }) };
  const update: any = { getStatus: jest.fn().mockReturnValue({ currentVersion: '1.2.3', installDir: 'C:/secret', canSelfUpdate: true, pgDumpFound: false, pending: { v: 1 } }) };
  const t = new KovaMoreTools(new KovaToolRegistry({} as any), deposits, ledger, utility, repayment, hold, day, members, users, update);
  const by = (n: string) => t.all().find((x) => x.name === n)!;

  it('registers 9 read-only tools with unique names', () => {
    expect(t.all()).toHaveLength(9);
    expect(new Set(t.all().map((x) => x.name)).size).toBe(9);
    expect(t.all().every((x) => x.readOnly)).toBe(true);
  });
  it('bank ledger and savings day book ask for what is missing', async () => {
    await expect(by('bank_ledger').run({ bankHeadCode: 'a1004' }, ctx)).rejects.toThrow(/period/);
    await expect(by('day_book_sb').run({}, ctx)).rejects.toThrow(/day/);
    await by('bank_ledger').run({ bankHeadCode: 'a1004', fromDate: '2026-12-01', toDate: '2026-12-02' }, ctx);
    expect(ledger.getBankDetailLedger).toHaveBeenCalledWith(expect.objectContaining({ bank_head_code: 'A1004' }));
    expect(((await by('day_book_sb').run({ date: '2026-12-01' }, ctx)) as any).rows).toHaveLength(1);
  });
  it('passbook passes the member', async () => {
    await by('passbook').run({ memberNumber: '610031521' }, ctx);
    expect(deposits.getPassBookPrinting).toHaveBeenCalledWith({ memberNo: '610031521', fromDate: undefined, toDate: undefined });
  });
  it('early-closure quote is read-only, uses the default day, checks a given day, and needs its own window right', async () => {
    const r: any = await by('early_closure_quote').run({ caseNumber: '55', memberNumber: '610031521' }, ctx);
    expect(repayment.calculateEarlyClosure).toHaveBeenCalledWith('55', new Date(2026, 11, 19), 0, true, '610031521', false, false, undefined);
    expect(r.rows.find((x: any) => x.item === 'Principal').value).toBe(1000.46);
    expect(r.rows.some((x: any) => x.item === 'Rows')).toBe(false);
    expect(r.summary).toMatch(/nothing is closed/);
    await by('early_closure_quote').run({ caseNumber: '55', closureDate: '2026-12-31' }, ctx);
    expect(hold.assertClosureDateAllowed).toHaveBeenCalled();
    expect(by('early_closure_quote').requiredActions).toEqual(['LOAN_EARLY_CLOSURE']);
  });
  it('recovery details asks for month and year, then shows the facts', async () => {
    await expect(by('recovery_details').run({ memberNumber: '610031521' }, ctx)).rejects.toThrow(/month/);
    await expect(by('recovery_details').run({ memberNumber: '610031521', month: 'DEC' }, ctx)).rejects.toThrow(/year/);
    const r: any = await by('recovery_details').run({ memberNumber: '610031521', month: 'dec', year: '2026' }, ctx);
    expect(utility.getRecoveryDetails).toHaveBeenCalledWith({ memberNo: '610031521', month: 'DEC', year: 2026 });
    expect(r.rows.map((x: any) => x.item)).toEqual(['Total Demand', 'Recovered']);
  });
  it('member list passes the status and says when more exist', async () => {
    const r: any = await by('member_list').run({ status: 'INACTIVE' }, ctx);
    expect(members.findAll).toHaveBeenCalledWith(expect.objectContaining({ status: 'INACTIVE', limit: 100 }));
    expect(r.summary).toBe('250 member(s), the first 1 shown');
  });
  it('user list never shows passwords or tokens and needs the user window right', async () => {
    const r: any = await by('user_list').run({ active: 'yes' }, ctx);
    expect(users.findAllUsers).toHaveBeenCalledWith(1, 100, undefined, true, undefined);
    expect(r.columns.map((c: any) => c.key)).toEqual(['username', 'isActive']);
    expect(by('user_list').requiredActions).toEqual(['USER_MANAGEMENT']);
    expect(tableFrom([{ a: 1, apiToken: 'z', otpCode: 'q' }], 't').columns.map((c) => c.key)).toEqual(['a']);
  });
  it('system status is administrator-only and hides folder names', async () => {
    expect(by('system_status').adminOnly).toBe(true);
    const r: any = await by('system_status').run({}, ctx);
    expect(r.summary).toBe('Backend version 1.2.3');
    expect(JSON.stringify(r.rows)).not.toMatch(/secret/);
  });
  it('support draft sends nothing and offers the Support Desk', async () => {
    const r: any = await by('support_draft').run({ problem: 'Receipt will not save' }, ctx);
    expect(r.rows[0].draft).toContain('Problem: Receipt will not save');
    expect(r.rows[0].draft).toContain('Reported by: ann');
    expect(r.openActions).toEqual([{ action: 'SUPPORT_DESK', title: 'Open Support Desk' }]);
  });
  it('every service the tools inject is exported by its module', () => {
    expect(exported(SystemUpdateModule)).toContain('SystemUpdateService');
    expect(exported(MemberV2Module)).toContain('MemberCrudService');
    expect(exported(DayBookModule)).toContain('DayBookService');
    expect(exported(AdminModule)).toContain('UserManagementService');
    expect(exported(ReportV2Module)).toEqual(expect.arrayContaining(['DepositReportsService', 'CashBookReportsService', 'UtilityReportsService']));
    expect(exported(LoanV2Module)).toEqual(expect.arrayContaining(['LoanRepaymentService', 'LoanEarlyClosureHoldService']));
  });
});
