import { DividendReportsService } from '../../../src/modules/report/services-v2/dividend-reports.service';

describe('DividendReportsService', () => {
  let service: DividendReportsService;
  let dataSource: any;

  beforeEach(() => {
    dataSource = {
      query: jest.fn(),
    };
    service = new DividendReportsService(dataSource);
  });

  describe('getDividendReport', () => {
    it('calculates dividend per member based on declared dividend rate and shares', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '1' }]) // totalCountRes
        .mockResolvedValueOnce([
          {
            member_no: '1001',
            member_name: 'Asha Patil',
            office_name: 'Main Branch',
            share_balance: '10000',
            dividend_amount: '800',
            dividend_rate: '8',
          },
        ]); // result

      const report = await service.getDividendReport({
        year: 2026,
        dividendRate: 8,
      });

      expect(report.success).toBe(true);
      expect(report.data).toHaveLength(1);
      expect(report.data[0].memberNo).toBe('1001');
      expect(report.data[0].shareAmount).toBe(10000);
      expect(report.data[0].dividendAmount).toBe(800);
    });

    it('ES-598: every row says whether it is calculated, credited, paid, or only an estimate', async () => {
      const row = { member_no: '1', member_name: 'A', office_name: 'O', share_balance: '1000', dividend_amount: '100', dividend_rate: '10' };
      dataSource.query
        .mockResolvedValueOnce([{ count: '4' }])
        .mockResolvedValueOnce([
          { ...row, is_calculated: false, is_paid: null, is_credited: false },
          { ...row, is_calculated: true, is_paid: false, is_credited: false },
          { ...row, is_calculated: true, is_paid: false, is_credited: true },
          { ...row, is_calculated: true, is_paid: true, is_credited: false },
        ]);
      const report: any = await service.getDividendReport({ year: 2026, dividendRate: 10 });
      expect(report.data.map((d: any) => d.status)).toEqual(['Estimate (not calculated)', 'Calculated', 'Credited to Share Value', 'Paid in cash']);
      expect(report.data.map((d: any) => d.isEstimate)).toEqual([true, false, false, false]);
      expect(report.calculatedCount).toBe(3);
    });

    it('rejects unreasonable dividend rates (e.g. > 100% or negative)', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '0' }])
        .mockResolvedValueOnce([]);

      // Gap: service does not validate dividend rate <= 100% and accepts 250%
      await expect(
        service.getDividendReport({
          year: 2026,
          dividendRate: 250,
        }),
      ).rejects.toThrow();
    });
  });

  describe('getDividendPaid', () => {
    it('lists paid dividends and paid status with disbursement vouchers', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '1' }]) // totalCountRes
        .mockResolvedValueOnce([
          {
            member_no: '1001',
            member_name: 'Asha Patil',
            office_name: 'Main',
            warrant_no: 'W001',
            payment_date: '2026-08-15',
            dividend_amount: '800',
            cheque_no: 'CHQ123',
          },
        ]); // result

      const res = await service.getDividendPaid({ year: 2026 });

      expect(res.data).toHaveLength(1);
      expect(res.data[0].memberNo).toBe('1001');
    });
  });

  describe('getDividendWarrant', () => {
    it('generates warrant layout data with member details and amount', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          member_no: '1001',
          member_name: 'Asha Patil',
          address: 'Pune',
          office_name: 'Main',
          share_balance: '5000',
          dividend_amount: '500',
          dividend_rate: '10',
          cheque_no: 'CHQ01',
          year: 2026,
          payment_date: '2026-08-01',
        },
      ]);

      const res = await service.getDividendWarrant({
        memberNo: '1001',
        year: 2026,
      });

      expect(res.data).toHaveLength(1);
      expect(res.data[0].dividendAmount).toBe(500);
    });
  });

  describe('getInterestCertificate (legacy Pr_Rpt_GetInterestCertificate)', () => {
    const member = { member_no: '610022854', member_name: 'VIKAS PATRE', pf_no: '149980', office_name: 'BHILAI' };
    const sums = (repaid: any, intt: any) => [{ loan_repaid: repaid, interest_paid: intt }];

    it('returns the loan repaid and the interest paid for the member in a From / To period', async () => {
      dataSource.query.mockResolvedValueOnce([member]).mockResolvedValueOnce(sums('300000', '64500'));
      const cert = await service.getInterestCertificate({ memberNo: '610022854', fromDate: '2024-04-01', toDate: '2025-03-31' });
      expect(cert).toEqual({
        memberNo: '610022854', memberName: 'VIKAS PATRE', pfNo: '149980', officeName: 'BHILAI',
        fromDate: '2024-04-01', toDate: '2025-03-31', year: 2025, loanRepaid: 300000, totalInterest: 64500,
      });
      expect(dataSource.query.mock.calls[1][1]).toEqual(['610022854', '2024-04-01', '2025-03-31']);
    });

    it('a financial year (the year it ends in) is 1 April to 31 March', async () => {
      dataSource.query.mockResolvedValueOnce([member]).mockResolvedValueOnce(sums(0, 5375));
      const cert = await service.getInterestCertificate({ memberNo: '610031566', year: 2020 });
      expect(dataSource.query.mock.calls[1][1]).toEqual(['610031566', '2019-04-01', '2020-03-31']);
      expect(cert).toMatchObject({ fromDate: '2019-04-01', toDate: '2020-03-31', year: 2020, loanRepaid: 0, totalInterest: 5375 });
    });

    it('ES-894: loan repaid is principal on the regular and emergency loan heads by any voucher type; the income heads marked INTEREST = RLN; the member as a number', async () => {
      dataSource.query.mockResolvedValueOnce([member]).mockResolvedValueOnce(sums(0, 0));
      await service.getInterestCertificate({ memberNo: '610022854', year: 2025 });
      const sql = String(dataSource.query.mock.calls[1][0]);
      expect(sql).toContain("l.code IN ('A1002', 'A1047')");
      expect(sql).not.toContain("LEFT(l.receipt_vchr_no, 1) = 'D'"); // any voucher type counts, not only demand receipts
      expect(sql).toContain("UPPER(TRIM(interest)) = 'RLN'");
      expect(sql).toContain('l.mbno = $1::numeric');
      expect(String(dataSource.query.mock.calls[0][0])).toContain('m.mbno = $1::numeric');
      expect(sql).not.toContain('interest_ledger');
    });

    it('a member with no regular-loan repayment still gets his interest (the legacy printed nothing for him)', async () => {
      dataSource.query.mockResolvedValueOnce([member]).mockResolvedValueOnce(sums('0', '5375'));
      const cert: any = await service.getInterestCertificate({ memberNo: '610031566', year: 2020 });
      expect(cert.loanRepaid).toBe(0);
      expect(cert.totalInterest).toBe(5375);
    });

    it('an unknown member gives null, and money is rounded to paise', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getInterestCertificate({ memberNo: '123', year: 2026 })).resolves.toBeNull();
      dataSource.query.mockReset();
      dataSource.query.mockResolvedValueOnce([member]).mockResolvedValueOnce(sums('0.1', '0.2000001'));
      const cert: any = await service.getInterestCertificate({ memberNo: '610022854', year: 2026 });
      expect(cert).toMatchObject({ loanRepaid: 0.1, totalInterest: 0.2 });
    });

    it('bad input is a clear 400, not a database error, and nothing is queried', async () => {
      const bad: any[] = [
        [{ memberNo: 'abc', year: 2026 }, /Member number/],
        [{ memberNo: '', year: 2026 }, /Member number/],
        [{ memberNo: '1' }, /financial year or From and To/],
        [{ memberNo: '1', year: 1800 }, /financial year or From and To/],
        [{ memberNo: '1', fromDate: '2025-04-01' }, /both From and To/],
        [{ memberNo: '1', fromDate: '2026-04-01', toDate: '2025-04-01' }, /cannot be after/],
      ];
      for (const [dto, msg] of bad) await expect(service.getInterestCertificate(dto)).rejects.toThrow(msg);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });
});
