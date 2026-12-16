import { LoanReportsService } from '../../../src/modules/report/services-v2/loan-reports.service';

const loanRow = (o: any = {}) => ({
  member_no: '300167', member_name: 'JHODOO RAM', office_name: 'BHILAI', loan_type: 'RLN', loan_case_no: '16555',
  loan_amount: '183717', balance: '100000', interest_rate: '12.0000', total_installments: 50, installment_amount: '3674',
  disbursement_date: '2022-12-06', applied_amount: '183717', flg_sanctioned: 'Y', flg_paid: 'Y',
  surety1_mbno: '610026049', surety1_name: 'CHHATRA', surety2_mbno: '610031641', surety2_name: 'UTTAM', ...o,
});
const run = async (rows: any[]) => {
  const ds: any = { query: jest.fn().mockResolvedValueOnce([{ count: String(rows.length) }]).mockResolvedValueOnce(rows).mockResolvedValue([]) };
  const r: any = await new LoanReportsService(ds, {} as any).getMemberLoanDetail({ memberFrom: '30001358', memberTo: '990042379', loanType: 'RLN' });
  return { r, ds };
};

describe('Member Loan Detail (5.5)', () => {
  it('reads the application flags (loan_pending.flg_sanctioned / flg_paid) that drive the legacy row colours', async () => {
    const { r, ds } = await run([
      loanRow(),
      loanRow({ loan_case_no: '1', flg_sanctioned: 'Y', flg_paid: 'N' }),
      loanRow({ loan_case_no: '2', flg_sanctioned: 'N', flg_paid: 'N' }),
      loanRow({ loan_case_no: '3', flg_sanctioned: null, flg_paid: null }),
    ]);
    expect(String(ds.query.mock.calls[1][0])).toContain('lp.flg_sanctioned');
    expect(String(ds.query.mock.calls[1][0])).toContain('lp.flg_paid');
    expect(r.data.map((x: any) => [x.sanctioned, x.paid])).toEqual([[true, true], [true, false], [false, false], [null, null]]);
  });

  it('member 0 is no surety: blank, never "0" (the legacy prints nothing)', async () => {
    const { r } = await run([loanRow({ surety1_mbno: '0', surety1_name: '', surety2_mbno: 0, surety2_name: 'X' })]);
    expect(r.data[0]).toMatchObject({ surety1Mbno: '', surety1Name: '', surety2Mbno: '', surety2Name: '' });
  });

  it('a real surety keeps its member number and name', async () => {
    const { r } = await run([loanRow()]);
    expect(r.data[0]).toMatchObject({ surety1Mbno: '610026049', surety1Name: 'CHHATRA', surety2Mbno: '610031641', surety2Name: 'UTTAM' });
  });

  it('swaps a reversed member range and filters by loan type', async () => {
    const ds: any = { query: jest.fn().mockResolvedValue([{ count: '0' }]) };
    await new LoanReportsService(ds, {} as any).getMemberLoanDetail({ memberFrom: '990042379', memberTo: '30001358', loanType: 'RLN' });
    expect(ds.query.mock.calls[0][1]).toEqual(['30001358', '990042379', 'RLN']);
  });
});

describe('ES-717: the list is the loan APPLICATIONS, as the legacy', () => {
  it('starts from loan_pending and joins loan_master on member + case + type; filters on the application', async () => {
    const { ds } = await run([loanRow()]);
    const sql = String(ds.query.mock.calls[1][0]);
    expect(sql).toMatch(/FROM loan_pending lp\s+LEFT JOIN loan_master loan ON loan\.mbno = lp\.mbno AND loan\.loancaseno = lp\.loancaseno AND loan\.loantype = lp\.loantype/);
    expect(sql).toContain('lp.sanctioned_amt');
    expect(sql).toContain('lp.sanctioned_date');
    expect(sql).toContain('lp.app_date');
    const count = String(ds.query.mock.calls[0][0]);
    expect(count).toContain('lp.mbno::numeric >= $1');
    expect(count).toContain('lp.loantype = $3');
  });

  it('sends the applied date and the sanctioned figures of the application', async () => {
    const { r } = await run([loanRow({ loan_amount: '13524', applied_amount: '13524', applied_date: '2018-10-31', disbursement_date: '2018-10-31', interest_rate: 0, installment_amount: 0, balance: '0' })]);
    expect(r.data[0]).toMatchObject({ loanAmount: 13524, appliedAmount: 13524, interestRate: 0, installmentAmount: 0, balance: 0 });
    expect(r.data[0].appliedDate).toBe('2018-10-31');
  });
});

import { MemberReportsService } from '../../../src/modules/report/services-v2/member-reports.service';

describe('ES-718: Member Statement counts the balances carried into the ledger', () => {
  it('sends the fundsmaster openings (share, FRS, RD/CD, FRS 2) and the head names, even when the member has no ledger row', async () => {
    const q = jest.fn()
      .mockResolvedValueOnce([{ mbno: '30001358', member_name: 'HIMMAT SINGH', office_name: 'DALLI RAJHRA' }]) // member
      .mockResolvedValueOnce([{ count: '0' }]) // count
      .mockResolvedValueOnce([]) // transactions
      .mockResolvedValueOnce([{ share: 100, md: 1344, cd: 72744, md1: 2856 }]) // fundsmaster
      .mockResolvedValueOnce([{ rln: 0, aln: 0 }]) // ES-892 loan openings
      .mockResolvedValueOnce([{ code: 'L1001', head_name: 'SHARE VALUE' }, { code: 'L1004', head_name: 'COMPULSORY DEPOSIT' }]); // head names
    const r: any = await new (MemberReportsService as any)({ query: q }).getMemberStatement({ memberNo: '30001358', fromDate: '2000-01-01', toDate: '2027-03-31' });
    expect(r.openings).toEqual({ A1002: 0, A1047: 0, L1001: 100, L1002: 1344, L1004: 72744, L1045: 2856 });
    expect(r.headNames).toEqual({ L1001: 'SHARE VALUE', L1004: 'COMPULSORY DEPOSIT' });
    expect(r.transactions).toEqual([]);
    expect(String(q.mock.calls[3][0])).toContain('fundsmaster');
  });

  it('a member with no fundsmaster row has all openings at 0', async () => {
    const q = jest.fn()
      .mockResolvedValueOnce([{ mbno: '1', member_name: 'A', office_name: 'O' }]).mockResolvedValueOnce([{ count: '0' }]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const r: any = await new (MemberReportsService as any)({ query: q }).getMemberStatement({ memberNo: '1' });
    expect(r.openings).toEqual({ A1002: 0, A1047: 0, L1001: 0, L1002: 0, L1004: 0, L1045: 0 });
  });
});
