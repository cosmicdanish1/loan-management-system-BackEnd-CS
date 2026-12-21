import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';

describe('LoanReportsService', () => {
  let service: LoanReportsService;
  let dataSource: any;

  beforeEach(() => {
    dataSource = {
      query: jest.fn(),
    };
    service = new LoanReportsService(dataSource, {} as any);
  });

  describe('getDefaulterList', () => {
    const cand = (no: string, bal: string) => ({ member_no: no, member_name: 'M ' + no, office_name: 'O', loan_type: 'RLN', loan_case_no: 'C' + no, case_loans: '1', loan_amount: '100000', balance: bal, installments: 24, last_payment_date: null });
    // dueDate decides overdue: 2020 is long past, 2999 is not yet due
    const late = (penalDue: number, dueDate = '2020-01-01') => ({ unpaidInstallments: [{ dueDate, penalDue }] });
    const notDue = { unpaidInstallments: [{ dueDate: '2999-01-01', penalDue: 0 }] };
    let repayment: any;
    beforeEach(() => {
      repayment = { getDueStatus: jest.fn() };
      service = new LoanReportsService(dataSource, repayment);
    });

    it('lists only loans with an installment past grace, with months overdue and penal due', async () => {
      dataSource.query.mockResolvedValueOnce([cand('1', '50000'), cand('2', '40000'), cand('3', '30000')]);
      repayment.getDueStatus.mockImplementation(async (c: string) =>
        c === 'C1' ? late(375) : c === 'C2' ? notDue : { unpaidInstallments: [] });

      const r = await service.getDefaulterList({ minBalance: 5000 });

      expect(r.metadata.totalCount).toBe(1);
      expect(r.data[0]).toMatchObject({ memberNo: '1', penalDue: 375, balance: 50000 });
      expect(r.data[0].monthsOverdue).toBeGreaterThan(60);
    });

    it('orders by months overdue, then balance, then case no, and pages the result', async () => {
      dataSource.query.mockResolvedValueOnce([cand('1', '10000'), cand('2', '90000'), cand('3', '90000'), cand('4', '5000')]);
      repayment.getDueStatus.mockImplementation(async (c: string) => c === 'C4' ? late(10, '2010-01-01') : late(25));

      const all = await service.getDefaulterList({});
      expect(all.data.map((d: any) => d.loanCaseNo)).toEqual(['C4', 'C2', 'C3', 'C1']);

      const page = await service.getDefaulterList({ limit: 2, offset: 1 });
      expect(page.data.map((d: any) => d.loanCaseNo)).toEqual(['C2', 'C3']);
      expect(page.metadata).toEqual({ totalCount: 4, limit: 2, offset: 1, unresolvedLoans: 0 });
    });

    it('ES-935: loans that share a case number are checked per member + loan type', async () => {
      dataSource.query.mockResolvedValueOnce([
        { ...cand('1', '50000'), loan_case_no: 'SHARED', case_loans: '2' },
        { ...cand('2', '40000'), loan_case_no: 'SHARED', case_loans: '2' },
      ]);
      repayment.getDueStatus.mockImplementation(async (_c: string, _d: Date, who: any) => who.mbno === '1' ? late(5) : notDue);
      const r = await service.getDefaulterList({ minBalance: 1 });
      expect(repayment.getDueStatus).toHaveBeenCalledTimes(2);
      expect(repayment.getDueStatus).toHaveBeenCalledWith('SHARED', expect.any(Date), { mbno: '1', loantype: 'RLN' });
      expect(repayment.getDueStatus).toHaveBeenCalledWith('SHARED', expect.any(Date), { mbno: '2', loantype: 'RLN' });
      expect(r.data.map((d: any) => d.memberNo)).toEqual(['1']);
      expect(r.metadata.unresolvedLoans).toBe(0);
    });

    it('ES-949: filters by loanType in memory; the one cached query is not narrowed by the type', async () => {
      dataSource.query.mockResolvedValueOnce([cand('1', '50000'), { ...cand('2', '40000'), loan_type: 'ELN' }]);
      repayment.getDueStatus.mockResolvedValue(late(10));
      const r = await service.getDefaulterList({ loanType: 'ELN' });
      expect(r.data.map((d: any) => d.memberNo)).toEqual(['2']);
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      expect(dataSource.query.mock.calls[0][0]).not.toContain('loan.loantype = $');
    });

    it('skips a loan whose schedule cannot be read instead of guessing', async () => {
      dataSource.query.mockResolvedValueOnce([cand('1', '50000')]);
      repayment.getDueStatus.mockRejectedValue(new Error('no schedule'));
      const r = await service.getDefaulterList({ loanType: 'X' });
      expect(r.data).toEqual([]);
    });

    it('two simultaneous requests share one calculation (Dashboard + report open together)', async () => {
      dataSource.query.mockResolvedValue([cand('1', '50000'), cand('2', '40000')]);
      repayment.getDueStatus.mockResolvedValue(late(10));
      const [a, b] = await Promise.all([service.getDefaulterList({ minBalance: 1 }), service.getDefaulterList({ minBalance: 1 })]);
      expect(a.metadata.totalCount).toBe(2);
      expect(b.metadata.totalCount).toBe(2);
      expect(dataSource.query).toHaveBeenCalledTimes(1);
      expect(repayment.getDueStatus).toHaveBeenCalledTimes(2);
    });

    it('a list older than 5 minutes is served at once while one background run refreshes it', async () => {
      const realNow = Date.now;
      let now = realNow();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        dataSource.query.mockResolvedValue([cand('1', '50000')]);
        repayment.getDueStatus.mockResolvedValue(late(10));
        await service.getDefaulterList({ minBalance: 1 });
        expect(dataSource.query).toHaveBeenCalledTimes(1);

        now += 10 * 60_000; // stale, but younger than 6 hours
        dataSource.query.mockResolvedValue([cand('1', '50000'), cand('2', '40000')]);
        const stale = await service.getDefaulterList({ minBalance: 1 });
        expect(stale.metadata.totalCount).toBe(1); // the old list, no waiting
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        expect(dataSource.query).toHaveBeenCalledTimes(2); // refresh was started
        const fresh = await service.getDefaulterList({ minBalance: 1 });
        expect(fresh.metadata.totalCount).toBe(2); // and its result is used next time
      } finally {
        (Date.now as any).mockRestore?.();
        Date.now = realNow;
      }
    });

    it('a list older than 6 hours is not served: the caller waits for a fresh run', async () => {
      const realNow = Date.now;
      let now = realNow();
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        dataSource.query.mockResolvedValue([cand('1', '50000')]);
        repayment.getDueStatus.mockResolvedValue(late(10));
        await service.getDefaulterList({ minBalance: 1 });
        now += 7 * 60 * 60_000;
        dataSource.query.mockResolvedValue([cand('1', '50000'), cand('2', '40000')]);
        const r = await service.getDefaulterList({ minBalance: 1 });
        expect(r.metadata.totalCount).toBe(2);
      } finally {
        (Date.now as any).mockRestore?.();
        Date.now = realNow;
      }
    });

    it('rejects a bad limit or offset', async () => {
      await expect(service.getDefaulterList({ limit: -1 })).rejects.toThrow('limit');
      await expect(service.getDefaulterList({ offset: 1.5 })).rejects.toThrow('offset');
    });
  });

  describe('getNewLoanDisbursed', () => {
    it('lists loans disbursed within specified date range', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '1' }]) // countRes
        .mockResolvedValueOnce([
          {
            disbursement_date: '2026-09-15',
            loan_case_no: 'LC101',
            member_no: '1002',
            member_name: 'Suresh Patil',
            loan_amount: '200000',
            loan_type: 'RLN',
            interest_rate: '9.5',
            installments: 36,
            installment_amount: '6354.00',
          },
        ]); // data

      const res = await service.getNewLoanDisbursed({
        fromDate: '2026-09-01',
        toDate: '2026-09-30',
      });

      expect(res).toBeDefined();
      expect(res.data).toHaveLength(1);
      // ES-710: the instalment amount is sent (the window printed NaN without it)
      expect(res.data[0].installmentAmount).toBe(6354);
      expect(String(dataSource.query.mock.calls[1][0])).toContain('instal_amt');
    });

    it('slices unvalidated date strings without validating date format', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ count: '0' }])
        .mockResolvedValueOnce([]);

      // Gap: service does not validate fromDate / toDate before slicing to length 10
      await expect(
        service.getNewLoanDisbursed({
          fromDate: 'invalid-date',
          toDate: '2026-09-30',
        }),
      ).rejects.toThrow();
    });
  });

  describe('getMemberLoanLedger', () => {
    it('fetches schedule, repayments and balance trail for member loan', async () => {
      dataSource.query
        .mockResolvedValueOnce([{ member_name: 'Asha Patil' }]) // memberQuery
        .mockResolvedValueOnce([
          {
            loancaseno: 'LC01',
            mbno: '1001',
            loan_amt: '50000',
            payment_date: '2026-01-01',
            loantype: 'RLN',
          },
        ]) // loanRows
        .mockResolvedValueOnce([
          {
            date: new Date('2026-08-10'),
            payment_amount: 5000,
            principal_amount: 4500,
            interest_amount: 500,
            penal_amount: 0,
            receipt_no: 'R101',
            narration: 'EMI Payment',
            is_payroll_lag_credit: false,
          },
        ]) // payments
        .mockResolvedValueOnce([
          { principal_paid: '5000' },
        ]); // before

      const ledger = await service.getMemberLoanLedger({
        memberNo: '1001',
        loanCaseNo: 'LC01',
        fromDate: '2026-08-01',
        toDate: '2026-08-31',
      });

      expect(ledger).toBeDefined();
      expect(ledger.transactions).toHaveLength(1);
    });

    it('rejects missing or empty memberNo', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      // Gap: accepts empty memberNo without validation
      await expect(
        service.getMemberLoanLedger({ memberNo: '' }),
      ).rejects.toThrow();
    });
  });

  describe('getSuretyRegister', () => {
    const row = (o: any = {}) => ({
      member_no: '1050', member_name: 'Vijay Shinde', loan_no: 'LC55', loan_type: 'RLN', loan_amount: '100000',
      surety_mbno: '1001', surety_name: 'Asha Patil', surety2_mbno: '0', surety2_name: '', outstanding_balance: '80000', ...o,
    });

    it('returns loans where the member stands as guarantor/surety', async () => {
      dataSource.query.mockResolvedValueOnce([row()]);
      const sureties = await service.getSuretyRegister({ memberNo: '1001' });
      expect(sureties).toHaveLength(1);
      expect(sureties[0]).toMatchObject({ mbno: '1050', suretyMbno: '1001', suretyName: 'Asha Patil', loanAmount: 100000, outstandingBalance: 80000 });
    });

    it('surety 0 means no surety: it prints nothing (it used to print 0), and the second surety is returned too', async () => {
      dataSource.query.mockResolvedValueOnce([
        row({ surety_mbno: '0', surety_name: 'X', surety2_mbno: '610024243', surety2_name: 'A ANAND' }),
        row({ surety_mbno: '610031971', surety_name: 'MAAN MEENA', surety2_mbno: '0' }),
      ]);
      const [a, b] = await service.getSuretyRegister({ memberNo: '1' });
      expect(a).toMatchObject({ suretyMbno: '', suretyName: '', surety2Mbno: '610024243', surety2Name: 'A ANAND' });
      expect(b).toMatchObject({ suretyMbno: '610031971', suretyName: 'MAAN MEENA', surety2Mbno: '', surety2Name: '' });
    });

    it('a range of more than 1000 members is refused with the count, as the legacy "Select Upto 1000 Members"', async () => {
      dataSource.query.mockResolvedValueOnce([{ n: '2650' }]);
      await expect(service.getSuretyRegister({ memberFrom: '30001358', memberTo: '610026946' })).rejects.toThrow(/Select upto 1000 members: this range has 2650/);
      expect(dataSource.query).toHaveBeenCalledTimes(1); // the register itself is not run
    });

    it('exactly 1000 members is allowed, the range may be typed either way round, and no hidden 500-row cut applies', async () => {
      dataSource.query.mockResolvedValueOnce([{ n: '1000' }]).mockResolvedValueOnce([]);
      await service.getSuretyRegister({ memberFrom: '610026946', memberTo: '610000000' });
      const [countSql, countParams] = dataSource.query.mock.calls[0];
      expect(String(countSql)).toContain('FROM member_master');
      expect(countParams).toEqual([610000000, 610026946]);
      const [sql, params] = dataSource.query.mock.calls[1];
      expect(params).toEqual(['610000000', '610026946']);
      expect(String(sql)).not.toContain('LIMIT');
    });

    it('an explicit limit still pages, capped', async () => {
      dataSource.query.mockResolvedValueOnce([{ n: '5' }]).mockResolvedValueOnce([]);
      await service.getSuretyRegister({ memberFrom: '1', memberTo: '9', limit: 999999, offset: 10 });
      const [sql, params] = dataSource.query.mock.calls[1];
      expect(String(sql)).toContain('LIMIT $3');
      expect(params).toEqual(['1', '9', 50000, 10]);
    });

    it('a non-numeric range is a clear 400, and the loan is joined on member, case and type', async () => {
      await expect(service.getSuretyRegister({ memberFrom: 'abc', memberTo: '9' })).rejects.toThrow(/must be numbers/);
      expect(dataSource.query).not.toHaveBeenCalled();
      dataSource.query.mockResolvedValueOnce([]);
      await service.getSuretyRegister({ memberNo: '1001' });
      expect(String(dataSource.query.mock.calls[0][0])).toContain('lm.loantype = lp.loantype');
      expect(String(dataSource.query.mock.calls[0][0])).toContain("COALESCE(m.m_name, '')"); // the whole name, not first + last
    });
  });

  describe('getLoanContributionsRegister (12.6)', () => {
    it('a reversed period and a bad member number are clear 400s and nothing is queried', async () => {
      await expect(service.getLoanContributionsRegister({ memberNo: '610031566', fromDate: '2026-12-02', toDate: '2020-04-01' })).rejects.toThrow(/cannot be after/);
      await expect(service.getLoanContributionsRegister({ memberNo: 'abc', fromDate: '2020-04-01', toDate: '2026-12-02' })).rejects.toThrow(/must be a number/);
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('an unknown member is a 404, and the member is read by number with the whole name', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getLoanContributionsRegister({ memberNo: '999', fromDate: '2020-04-01', toDate: '2026-12-02' })).rejects.toThrow(/Member not found/);
      const sql = String(dataSource.query.mock.calls[0][0]);
      expect(sql).toContain('mbno = $1::numeric');
      expect(sql).toContain("COALESCE(m_name, '')");
    });
  });

  describe('getLoanNilCertificate', () => {
    const memberRow = { member_name: 'Mr A CHANDRASEKHAR', doj: '1991-12-05' };
    const loanRow = (o: any = {}) => ({ loan_type: 'RLN', case_no: '889295', balance: '200000.0000', ...o });

    it('a member with no loan balance gets a nil certificate (the data comes back directly, not wrapped a second time)', async () => {
      dataSource.query.mockResolvedValueOnce([memberRow]).mockResolvedValueOnce([]);
      const cert = await service.getLoanNilCertificate('610021192');
      expect(cert).toEqual({ memberNo: '610021192', memberName: 'Mr A CHANDRASEKHAR', joiningDate: '1991-12-05', isNil: true, outstandingLoans: [] });
      expect((cert as any).success).toBeUndefined();
      expect((cert as any).data).toBeUndefined();
    });

    it('lists each outstanding loan with its type name, case number and balance', async () => {
      dataSource.query.mockResolvedValueOnce([memberRow]).mockResolvedValueOnce([
        loanRow(), loanRow({ loan_type: 'ALN', case_no: '20095', balance: '345997' }), loanRow({ loan_type: 'ELN', case_no: '7', balance: '10.005' }),
      ]);
      const cert = await service.getLoanNilCertificate('610021192');
      expect(cert.isNil).toBe(false);
      expect(cert.outstandingLoans).toEqual([
        // ES-896: each loan also carries the interest and the penalty due on it (0 when the loan has no overdue installment).
        { headName: 'Regular Loan', headCode: '889295', balance: 200000, interestDue: 0, penalDue: 0 },
        { headName: 'Emergency Loan', headCode: '20095', balance: 345997, interestDue: 0, penalDue: 0 },
        { headName: 'Loan Against RD', headCode: '7', balance: 10.01, interestDue: 0, penalDue: 0 },
      ]);
    });

    it('a member that does not exist is a 404, never a nil certificate', async () => {
      dataSource.query.mockResolvedValueOnce([]);
      await expect(service.getLoanNilCertificate('999')).rejects.toThrow(/not found/);
      expect(dataSource.query).toHaveBeenCalledTimes(1); // the loans are not even looked at
    });

    it('a member number that is not a number is a 400 and nothing is queried', async () => {
      for (const bad of ['abc', '', ' ', '12;DROP', '1.5']) await expect(service.getLoanNilCertificate(bad)).rejects.toThrow(/must be a number/);
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('the whole name (prefix, first, middle, last) is read and the member is matched as a number', async () => {
      dataSource.query.mockResolvedValueOnce([memberRow]).mockResolvedValueOnce([]);
      await service.getLoanNilCertificate('610021192');
      const [memberSql, loanSql] = dataSource.query.mock.calls.map((c: any[]) => String(c[0]));
      expect(memberSql).toContain("COALESCE(m_name, '')");
      expect(memberSql).toContain('mbno = $1::numeric');
      expect(loanSql).toContain('mbno = $1::numeric');
      expect(loanSql).toContain('CAST(balance AS numeric) > 0');
    });
  });
});
