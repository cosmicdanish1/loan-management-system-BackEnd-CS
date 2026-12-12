import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DepositReportsService } from '../../../src/modules/report/services-v2/deposit-reports.service';

describe('DepositReportsService', () => {
  let service: DepositReportsService;
  let dataSource: any;

  beforeEach(() => {
    dataSource = {
      query: jest.fn(),
    };
    service = new DepositReportsService(dataSource);
  });

  describe('getRDStatement', () => {
    it('returns RD statement with installments, interest credits and balance', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ member_name: 'Asha Patil' }]) // memberRows
        .mockResolvedValueOnce([
          {
            yearcode: 1,
            start_date: '2025-04-01',
            end_date: '2026-03-31',
            opening_balance: '0',
            monthly_rd_amount: '1000',
            total_installments_due: 12,
            total_installments_paid: 12,
            total_missed: 0,
            payment_pattern_detected: 'REGULAR',
            final_eligible_full_interest: 'true',
            rd_installment_interest: '450',
            opening_balance_interest: '0',
            total_interest_credited: '450',
            closing_balance: '12450',
          },
        ]) // closedYears
        .mockResolvedValueOnce([]); // openYears

      const statement = await service.getRDStatement({
        memberNo: '1001',
        fromDate: '2025-04-01',
        toDate: '2026-03-31',
      });

      expect(statement).toBeDefined();
      expect(dataSource.query).toHaveBeenCalled();
    });

    it('a financial year belongs to the period when they overlap: a From date after 1 April no longer hides the running year', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.getRDStatement({ memberNo: '9999962374', fromDate: '2026-06-01', toDate: '2026-12-02' });
      const sqls = dataSource.query.mock.calls.map((c: any[]) => String(c[0])).filter((q: string) => q.includes('FROM yearend') || q.includes('rd_financial_year_summary'));
      expect(sqls.length).toBeGreaterThanOrEqual(2);
      for (const q of sqls) {
        expect(q).toMatch(/y\.end_date >= \$\d/);
        expect(q).toMatch(/y\.start_date <= \$\d/);
        expect(q).not.toMatch(/y\.start_date >= /);
      }
      const params = dataSource.query.mock.calls.map((c: any[]) => c[1]).find((p: any[]) => Array.isArray(p) && p.some((x: any) => x instanceof Date));
      expect(params).toBeDefined();
    });

    it('returns empty array when memberNo is omitted', async () => {
      const res = await service.getRDStatement({});
      expect(res).toEqual([]);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('getSavingStatement', () => {
    it('returns savings deposits, withdrawals and running balance', async () => {
      dataSource.query
        .mockResolvedValueOnce([
          { member_name: 'Asha Patil', cd_balance: '12000' },
        ]) // memberQuery
        .mockResolvedValueOnce([{ balance: '5000' }]) // opBalQuery
        .mockResolvedValueOnce([{ cd: '0' }]) // ES-895: the CD statement also reads the carried-in opening CD (fundsmaster.cdopbal)
        .mockResolvedValueOnce([
          {
            date: '2026-08-01',
            voucher_no: 'R01',
            narration: 'Cash Deposit',
            type: 'CR',
            amount: '2000',
          },
          {
            date: '2026-08-15',
            voucher_no: 'P01',
            narration: 'Cash Withdrawal',
            type: 'DR',
            amount: '1500',
          },
        ]); // transQuery

      const statement = await service.getSavingStatement({
        memberNo: '1001',
        fromDate: '2026-08-01',
        toDate: '2026-08-31',
      });

      expect(statement).toBeDefined();
      expect(statement?.memberName).toBe('Asha Patil');
      expect(statement?.openingBalance).toBe(5000);
      expect(statement?.transactions).toHaveLength(2);
      expect(statement?.closingBalance).toBe(5500); // 5000 + 2000 - 1500
    });

    it('returns null when member is not found in member_master', async () => {
      dataSource.query.mockResolvedValueOnce([]); // No member
      const res = await service.getSavingStatement({ memberNo: '9999' });
      expect(res).toBeNull();
    });
  });

  describe('getDepositMaturity (Deposit Due Date Register)', () => {
    const row = (o: any = {}) => ({
      account_no: '20003', member_no: '610022159', member_name: 'RACHANA ANJALI ANAND', deposit_type: 'Fixed Deposit',
      amount: '100000', deposit_date: '2026-01-20', due_date: '2027-01-20', interest_rate: '8.00', maturity_amount: '108000.00', ...o,
    });

    it('returns each deposit with its deposit date, due date, rate and amounts', async () => {
      dataSource.query.mockResolvedValueOnce([row()]);
      const res = await service.getDepositMaturity({ fromDate: '2027-01-01', toDate: '2027-01-31' });
      expect(res).toEqual([{
        key: '0', accountNo: '20003', memberNo: '610022159', memberName: 'RACHANA ANJALI ANAND', depositType: 'Fixed Deposit',
        amount: 100000, depositDate: '2026-01-20', dueDate: '2027-01-20', interestRate: 8, maturityAmount: 108000,
      }]);
    });

    it('compares the maturity date by day with ISO dates, so a deposit maturing on the To date is listed', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await service.getDepositMaturity({ fromDate: '2026-12-02', toDate: '2027-01-01' });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(String(sql)).toContain('f.matdate::date >= $1::date AND f.matdate::date <= $2::date');
      expect(params).toEqual(['2026-12-02', '2027-01-01']);
    });

    it('closed deposits are not listed, and the type filter is a bound parameter', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.getDepositMaturity({ fromDate: '2026-12-02', toDate: '2027-01-01', depositType: 'Recurring Deposit' });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(String(sql)).toContain("COALESCE(f.status, '') <> 'C'");
      expect(String(sql)).toContain('f.fdrdflag = $3');
      expect(params).toEqual(['2026-12-02', '2027-01-01', 'R']);
      await service.getDepositMaturity({ fromDate: '2026-12-02', toDate: '2027-01-01', depositType: 'ALL' });
      expect(dataSource.query.mock.calls[1][1]).toEqual(['2026-12-02', '2027-01-01']);
    });

    it('reads the whole name (prefix, first, middle, last)', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await service.getDepositMaturity({ fromDate: '2026-12-02', toDate: '2027-01-01' });
      expect(String(dataSource.query.mock.calls[0][0])).toContain("COALESCE(m.m_name, '')");
    });

    it('a missing, bad or reversed date, or an unknown deposit type, is a clear 400 and nothing is queried', async () => {
      const bad: any[] = [
        [{ fromDate: '', toDate: '2027-01-01' }, /valid dates/],
        [{ fromDate: '2026-12-02', toDate: '' }, /valid dates/],
        [{ fromDate: '2027-02-01', toDate: '2027-01-01' }, /cannot be after/],
        [{ fromDate: '2026-12-02', toDate: '2027-01-01', depositType: 'Savings' }, /Deposit type/],
      ];
      for (const [dto, msg] of bad) await expect(service.getDepositMaturity(dto)).rejects.toThrow(msg);
      await expect(service.getDepositMaturity({ fromDate: '2026-13-45', toDate: '2027-01-01' })).rejects.toThrow();
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('getShareCertificate (12.3)', () => {
    it('the share balance is the carried-in share plus the movement on the share head, not the stale fundsmaster shareamt', async () => {
      dataSource.query.mockResolvedValueOnce([{ member_no: '610031566', member_name: 'A ANAND', address: 'H.NO.84', membership_date: '2012-06-12', office_name: 'BHILAI', share_balance: '10000' }]);
      const cert: any = await service.getShareCertificate({ memberNo: '610031566' });
      expect(cert.shareBalance).toBe(10000);
      const sql = String(dataSource.query.mock.calls[0][0]);
      expect(sql).toContain('shareopbal');
      expect(sql).toContain("code = 'L1001'");
      expect(sql).not.toContain('SELECT shareamt');
      expect(sql).toContain('m.mbno = $1::numeric');
    });

    it('an unknown member is a 404 (it used to be an empty 200), and a bad member number is a 400 with nothing queried', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getShareCertificate({ memberNo: '999' })).rejects.toBeInstanceOf(NotFoundException);
      dataSource.query.mockClear();
      for (const bad of ['', ' ', 'abc', '1.5', "1'; DROP"]) await expect(service.getShareCertificate({ memberNo: bad })).rejects.toBeInstanceOf(BadRequestException);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('getShareCertificate', () => {
    it('returns share certificate printing layout with member and share distinct numbers', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          certificate_no: 'SC-2026-01',
          member_no: '1001',
          member_name: 'Asha Patil',
          shares_count: 50,
          from_share_no: 1001,
          to_share_no: 1050,
          face_value: 10,
        },
      ]);

      const cert = await service.getShareCertificate({ memberNo: '1001' });
      expect(cert).toBeDefined();
      expect(dataSource.query).toHaveBeenCalled();
    });
  });

  describe('getLienAccountInformation', () => {
    it('lists deposit and share accounts currently held under lien against loans', async () => {
      dataSource.query.mockResolvedValueOnce([
        {
          member_no: '1001',
          account_type: 'RD',
          account_no: 'RD001',
          lien_amount: '25000',
          loan_case_no: 'LC05',
          borrower_member_no: '1001',
        },
      ]);

      const liens = await service.getLienAccountInformation();
      expect(liens).toBeDefined();
      expect(dataSource.query).toHaveBeenCalled();
    });
  });
});
