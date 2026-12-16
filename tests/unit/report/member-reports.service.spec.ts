import { BadRequestException } from '@nestjs/common';
import { MemberReportsService } from '../../../src/modules/report/services-v2/member-reports.service';

describe('MemberReportsService', () => {
  let service: MemberReportsService;
  let dataSource: any;

  beforeEach(() => {
    dataSource = {
      query: jest.fn(),
    };
    service = new MemberReportsService(dataSource);
  });

  describe('getMemberProfile', () => {
    it('returns combined profile data including personal, nominee and balances', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          mbno: '1001',
          f_name: 'Asha',
          m_name: 'K',
          l_name: 'Patil',
          full_name: 'Asha K Patil',
          desig: 'Clerk',
          present_address: 'Pune',
          dob: '1985-05-15',
          dor: '2045-05-31',
          pfno: 'PF1234',
          basic_pay: '45000',
          nominee_name: 'Rohan Patil',
          nominee_address: 'Pune',
          nominee_relation: 'Son',
          office_name: 'Head Office',
          share_balance: '5000',
          cd_balance: '12000',
          regular_loan: '50000',
          emergency_loan: '10000',
          isactive: 'Y',
        },
      ]);

      const profile = await service.getMemberProfile({ memberNo: '1001' });

      expect(profile).toBeDefined();
      expect(profile?.memberNo).toBe('1001');
      expect(profile?.fullName).toBe('Asha K Patil');
      expect(profile?.nominee.name).toBe('Rohan Patil');
      expect(profile?.balances.shares).toBe(5000);
      expect(profile?.isActive).toBe(true);
    });

    it('returns null instead of throwing NotFoundException when member does not exist', async () => {
      dataSource.query.mockResolvedValueOnce([]); // No member found
      // Gap: service returns null instead of throwing NotFoundException
      await expect(service.getMemberProfile({ memberNo: '9999' })).rejects.toThrow();
    });

    it('rejects empty or whitespace member number', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      // Gap: accepts whitespace memberNo and executes query
      await expect(service.getMemberProfile({ memberNo: '   ' })).rejects.toThrow();
    });
  });

  describe('getMemberStatement', () => {
    it('returns ledger entries between fromDate and toDate with opening balance', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ mbno: '1001', full_name: 'Asha Patil' }]) // member info
        .mockResolvedValueOnce([{ count: '1' }]) // count
        .mockResolvedValueOnce([
          {
            trans_date: '2026-09-05',
            voucher_no: 'R01',
            narration: 'Deposit',
            trans_type: 'CR',
            amount: '1000',
          },
        ]) // transactions
        .mockResolvedValueOnce([{ balance: '2500' }]); // opening balance

      const statement = await service.getMemberStatement({
        memberNo: '1001',
        fromDate: '2026-09-01',
        toDate: '2026-09-30',
      });

      expect(statement).toBeDefined();
      expect(statement.transactions).toHaveLength(1);
    });
  });

  describe('getVotersList', () => {
    it('filters voters list by active status and minimum share holding criteria', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '1' }]) // count
        .mockResolvedValueOnce([
          {
            mbno: '1001',
            member_name: 'Asha Patil',
            office_name: 'Central',
            share_balance: 500,
          },
        ]); // data

      const list = await service.getVotersList({
        asOnDate: '2026-09-30',
        minShareAmount: 100,
      } as any);

      expect(list).toBeDefined();
      expect(list.data).toHaveLength(1);
    });
  });

  describe('getMemberBalanceRangeReport', () => {
    it('queries members within minBalance and maxBalance range', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '1' }]) // count
        .mockResolvedValueOnce([
          { mbno: '1001', member_name: 'Asha Patil', total_balance: '15000' },
        ]); // data

      const report = await service.getMemberBalanceRangeReport({
        minBalance: 10000,
        maxBalance: 20000,
      });

      expect(report).toBeDefined();
      expect(report.data).toHaveLength(1);
    });

    it('rejects when minBalance is greater than maxBalance', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '0' }])
        .mockResolvedValueOnce([]);

      // Gap: service does not validate minBalance <= maxBalance and returns empty results
      await expect(
        service.getMemberBalanceRangeReport({
          minBalance: 50000,
          maxBalance: 10000,
        }),
      ).rejects.toThrow();
    });
  });

  describe('getAccountBalanceReport (Account Balance window)', () => {
    const row = (over: Record<string, any> = {}) => ({ memberNo: '30001358', memberName: ' Mr HIMMAT SINGH ', shares: '100', compulsoryDeposit: '72744', frsBalance: '4200', regularLoan: '13524', emergencyLoan: '0', ...over });

    it('returns every figure the window draws, with the member number as text and a net balance that adds up', async () => {
      dataSource.query.mockResolvedValueOnce([row()]);
      const res = await service.getAccountBalanceReport({ fromAccountNo: '30001358', toAccountNo: '30001358' });
      expect(res).toEqual([{
        key: '0', memberNo: '30001358', memberName: 'Mr HIMMAT SINGH', shares: 100, compulsoryDeposit: 72744, frsBalance: 4200,
        regularLoan: 13524, emergencyLoan: 0, netBalance: 63520, // 100 + 72,744 + 4,200 - 13,524
      }]);
    });

    it('the From and To may be typed either way round', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.getAccountBalanceReport({ fromAccountNo: '610031566', toAccountNo: '30019872' });
      expect(dataSource.query.mock.calls[0][1]).toEqual([30019872, 610031566]);
    });

    it('reads the live tables (funds master, ledger, loan master), not the member_balances table', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.getAccountBalanceReport({ fromAccountNo: '1', toAccountNo: '2' });
      const sql = String(dataSource.query.mock.calls[0][0]);
      expect(sql).toContain('FROM fundsmaster');
      expect(sql).toContain('FROM ledger');
      expect(sql).toContain('FROM loan_master');
      expect(sql).not.toContain('member_balances');
      expect(sql).toContain("trans_type IN ('CR', 'R')"); // legacy receipt rows count as credit
    });

    it('a member with no funds or ledger row still lists, with zero balances (nothing is NaN)', async () => {
      dataSource.query.mockResolvedValueOnce([row({ shares: null, compulsoryDeposit: undefined, frsBalance: 'x', regularLoan: null, emergencyLoan: null })]);
      const [r] = await service.getAccountBalanceReport({ fromAccountNo: '1', toAccountNo: '2' });
      expect(r).toMatchObject({ shares: 0, compulsoryDeposit: 0, frsBalance: 0, regularLoan: 0, emergencyLoan: 0, netBalance: 0 });
    });

    it('money is rounded to paise', async () => {
      dataSource.query.mockResolvedValueOnce([row({ shares: '0.1', compulsoryDeposit: '0.2', frsBalance: '0', regularLoan: '0', emergencyLoan: '0' })]);
      const [r] = await service.getAccountBalanceReport({ fromAccountNo: '1', toAccountNo: '2' });
      expect(r.netBalance).toBe(0.3);
    });

    it('rejects a range that is not numeric with a clear message, not a database error', async () => {
      for (const [a, b] of [['abc', '5'], ['5', ''], ['-1', '5'], ['x', 'y']]) {
        await expect(service.getAccountBalanceReport({ fromAccountNo: a, toAccountNo: b })).rejects.toThrow(/must be numbers/);
      }
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  // ES-951: the statement is worked out for the chosen date, not read from the never-filled annualstatement table
  describe('getAnnualMemberStatement (ES-951)', () => {
    const row = (o: any = {}) => ({ memberNo: '610021030', memberName: 'A B', wingNo: '1', officeNo: '2', curThriftAmount: '732402.0000', opThriftAmount: '697402.004', curThriftInterest: '10.5', curShareAmount: '3000', opShareAmount: '3000', curWelfareAmount: '10175', opWelfareAmount: '9000', regularLoanBalance: '0', termLoanBalance: '280000.0000', ...o });
    const setup = (rows: any[], fy: any[] = [{ s: '2026-04-01' }]) => {
      dataSource.query.mockImplementation(async (sql: string) => {
        if (/FROM yearend/.test(sql)) return fy;
        if (/FROM society_details/.test(sql)) return [{ name: 'Soc', address: 'Addr' }];
        if (/FROM annualstatement/.test(sql)) throw new Error('must not read the annualstatement table');
        if (/WITH mv AS/.test(sql)) return rows;
        return [];
      });
    };
    const main = () => dataSource.query.mock.calls.find((c: any[]) => /WITH mv AS/.test(c[0]));
    it('uses the As-on date and the start of the financial year that holds it', async () => {
      setup([row()]);
      const r = await service.getAnnualMemberStatement({ asOnDate: '2026-12-16' });
      expect(main()[1].slice(0, 2)).toEqual(['2026-12-16', '2026-04-01']);
      expect(r.asOnDate).toBe('2026-12-16'); expect(r.financialYearStart).toBe('2026-04-01');
      expect(dataSource.query.mock.calls.find((c: any[]) => /FROM yearend/.test(c[0]))[1]).toEqual(['2026-12-16']);
    });
    it('a different date gives a different query date (it is no longer ignored)', async () => {
      setup([row()]);
      await service.getAnnualMemberStatement({ asOnDate: '2025-06-30' });
      expect(main()[1][0]).toBe('2025-06-30');
    });
    it('falls back to 1 April of the financial year when yearend has no row', async () => {
      setup([row()], []);
      expect((await service.getAnnualMemberStatement({ asOnDate: '2027-02-10' })).financialYearStart).toBe('2026-04-01');
      expect((await service.getAnnualMemberStatement({ asOnDate: '2026-07-10' })).financialYearStart).toBe('2026-04-01');
    });
    it('keeps the report fields the window reads, rounded to paise, and the member number as account number', async () => {
      setup([row()]);
      const r = await service.getAnnualMemberStatement({ asOnDate: '2026-12-16' });
      expect(r.reportData).toHaveLength(1);
      expect(r.reportData[0]).toMatchObject({ accountNo: '610021030', memberNo: '610021030', curThriftAmount: 732402, opThriftAmount: 697402, curThriftInterest: 10.5, curShareAmount: 3000, regularLoanBalance: 0, termLoanBalance: 280000 });
      expect(r.societyName).toBe('Soc');
    });
    it('leaves out a member whose figures are all zero on that date', async () => {
      setup([row({ memberNo: '1', curThriftAmount: '0', opThriftAmount: '0', curThriftInterest: '0', curShareAmount: '0', opShareAmount: '0', curWelfareAmount: '0', opWelfareAmount: '0', regularLoanBalance: '0', termLoanBalance: '0' }), row({ memberNo: '2' })]);
      expect((await service.getAnnualMemberStatement({ asOnDate: '2026-12-16' })).reportData.map((x: any) => x.memberNo)).toEqual(['2']);
    });
    it('wing and office are bound parameters, not text in the SQL', async () => {
      setup([row()]);
      await service.getAnnualMemberStatement({ asOnDate: '2026-12-16', wingNo: '7', officeNo: '9' });
      expect(main()[1]).toEqual(['2026-12-16', '2026-04-01', '7', '9']);
      expect(main()[0]).not.toMatch(/'7'|'9'/);
    });
    it('without a date it uses today instead of failing', async () => {
      dataSource.query.mockImplementation(async (sql: string) => /CURRENT_DATE/.test(sql) ? [{ d: '2026-12-16' }] : /FROM yearend/.test(sql) ? [] : /society_details/.test(sql) ? [] : []);
      expect((await service.getAnnualMemberStatement({})).asOnDate).toBe('2026-12-16');
    });
  });
});
