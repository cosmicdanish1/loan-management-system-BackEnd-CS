import { BadRequestException } from '@nestjs/common';
import { PassTransactionService } from '../../../src/modules/transaction/services-v2/pass-transaction.service';

type Call = { sql: string; params?: any[] };

interface RunnerOptions {
  header?: any;
  details?: any[];
  loan?: any;
  loanMasterRows?: any[];
  stagedRows?: any[];
  balances?: Record<string, number>;
  failOn?: string;
  ledgerRows?: any[];
  // ES-819 / ES-820
  shareRows?: any[];                       // ledger share credits (acc_type SHR) of the voucher
  loanState?: any;                         // result of the ES-820 "is the loan untouched" query
  holdTables?: boolean;                    // the repayment / early-closure hold tables exist
  holds?: Record<string, any[]>;           // hold rows by table name
  oldCases?: any[];                        // old loans absorbed by this disbursement
  consolidationRows?: any[];               // their deleted "Consolidated into" ledger rows
  lag?: string;                            // payroll-lag principal on the old case
}

const build = (opts: RunnerOptions = {}) => {
  const calls: Call[] = [];
  const qr: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      if (opts.failOn && sql.includes(opts.failOn)) throw new Error('database down');
      if (sql.includes('FROM vouchers WHERE "voucherNumber"')) return opts.header ? [opts.header] : [];
      if (/SELECT mbno, code, trans_type, trans_amt(, acc_type)? FROM transactions WHERE receipt_vchr_no/.test(sql)) return opts.stagedRows ?? [];
      if (/FROM transactions WHERE receipt_vchr_no/.test(sql)) return opts.details ?? [];
      if (sql.includes('MAX(ledgerid)')) return [{ max_id: '10' }];
      if (sql.includes('MAX(trans_no)')) return [{ max_no: '20' }];
      if (sql.includes('FROM loan_pending')) return opts.loan ? [opts.loan] : [];
      if (sql.includes('FROM loan_master WHERE loancaseno::text')) return opts.loanMasterRows ?? [];
      if (sql.includes('AS repayments')) return opts.loanState ? [opts.loanState] : [];
      if (sql.includes('to_regclass')) return opts.holdTables ? [{ ok: true }] : [{ ok: false }];
      if (/FROM (loan_repayment_holds|loan_early_closure_holds)/.test(sql)) {
        return opts.holds?.[/FROM (\w+)/.exec(sql)![1]] ?? [];
      }
      if (sql.includes('consolidated_into_loancaseno::text = $1 AND mbno')) return opts.oldCases ?? [];
      if (sql.includes('DELETE FROM loan_repayment_ledger')) return [opts.consolidationRows ?? [], (opts.consolidationRows ?? []).length];
      if (sql.includes('is_payroll_lag_credit')) return [{ lag: opts.lag ?? '0' }];
      if (sql.includes("acc_type = 'SHR'")) return opts.shareRows ?? [];
      if (sql.includes('FROM transactions WHERE receipt_vchr_no = $1')) return opts.stagedRows ?? [];
      if (sql.includes('INSERT INTO member_balances (mbno) VALUES')) { (opts.balances ??= {})[String(params?.[0])] = 0; return []; } // ES-836
      if (sql.includes('FROM member_balances WHERE mbno')) {
        const key = String(params?.[0]);
        return key in (opts.balances ?? {}) ? [{ bal: String(opts.balances![key]) }] : [];
      }
      if (sql.includes('SELECT mbno, loantype, loan_amt FROM loan_master')) return opts.loanMasterRows ?? [];
      if (sql.includes('pflag FROM headmaster')) return [{ pflag: 'A' }];
      if (/FROM ledger\s+WHERE receipt_vchr_no/.test(sql)) return opts.ledgerRows ?? [];
      if (sql.includes('FROM yearend')) return [];
      return [];
    }),
  };
  const dataSource: any = { createQueryRunner: jest.fn().mockReturnValue(qr), query: jest.fn().mockResolvedValue([]) };
  const config: any = { getConfigValue: jest.fn().mockResolvedValue(12) };
  const eligibility: any = { checkEligibility: jest.fn(), getDisbursementDeductions: jest.fn().mockResolvedValue([]) };
  const rdEvents: any = { recordLoanAddition: jest.fn(), removeLoanAddition: jest.fn().mockResolvedValue(0) };
  const repayment: any = { calculateEarlyClosure: jest.fn() };
  const reagreement: any = {
    passInTransaction: jest.fn().mockResolvedValue({ newLoanCaseNo: 'NEW1' }),
    reverseInTransaction: jest.fn().mockResolvedValue({ reversed: true }),
  };
  const lien: any = { place: jest.fn(), release: jest.fn(), reinstateConsolidated: jest.fn().mockResolvedValue(undefined) };

  const service = new PassTransactionService(
    dataSource, config, eligibility, rdEvents, repayment, reagreement, lien,
  );
  return { service, qr, calls, reagreement, eligibility, lien, repayment };
};

const journalHeader = (over: Partial<Record<string, any>> = {}) => ({
  voucherNumber: 'J1', voucherType: 'JOURNAL', status: 'PENDING', description: 'journal', memberId: null,
  remarks: '', bankName: null, chequeNumber: null, ...over,
});

describe('PassTransactionService guards', () => {
  it('rejects a missing or already posted voucher', async () => {
    const { service, qr } = build({ header: null });
    await expect(service.passTransaction('NOPE')).rejects.toBeInstanceOf(BadRequestException);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
  });

  it('rejects a reversal of a voucher that is not POSTED', async () => {
    const { service } = build({ header: null });
    await expect(service.reverseTransaction('NOPE')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('PassTransactionService journal posting', () => {
  it('moves the regular-loan balance down on a credit and posts the ledger leg', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'CR', trans_amt: '100', code: 'A1002', mbno: 1001, acc_type: 'RLN', narration: 'x' }],
      balances: { '1001': 500 },
    });

    const result = await service.passTransaction('J1', 'clerk');
    expect(result.success).toBe(true);

    const ledgerInsert = calls.find(({ sql }) => sql.includes('INSERT INTO ledger'));
    expect(ledgerInsert?.params).toEqual(expect.arrayContaining(['CR', 'A1002', 1001, 100, 'J1']));

    const balanceUpdate = calls.find(({ sql }) => sql.includes('UPDATE member_balances SET regularloan'));
    expect(balanceUpdate?.params).toEqual([400, 1001]);
    expect(calls.some(({ sql }) => sql.includes('INSERT INTO tblcashbook'))).toBe(false);
  });

  it('moves the emergency-loan balance up on a debit', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'DR', trans_amt: '150', code: 'A1047', mbno: 1001, acc_type: 'ALN' }],
      balances: { '1001': 200 },
    });

    await service.passTransaction('J1');
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET emergency_loan_balance'))?.params)
      .toEqual([350, 1001]);
  });

  it('does not touch member_balances for a head without a balance column', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'DR', trans_amt: '10', code: 'L1001', mbno: 1001 }],
      balances: { '1001': 200 },
    });
    await service.passTransaction('J1');
    expect(calls.some(({ sql }) => sql.includes('UPDATE member_balances'))).toBe(false);
  });

  it('debits compulsory_deposit and shares when the lines are staged as CD / SHR (loan settled from deposits)', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [
        { trans_no: 1, trans_type: 'DR', trans_amt: '1000', code: 'L1004', mbno: 1001, acc_type: 'CD' },
        { trans_no: 2, trans_type: 'DR', trans_amt: '200', code: 'L1001', mbno: 1001, acc_type: 'SHR' },
      ],
      balances: { '1001': 5000 },
    });
    await service.passTransaction('J1');
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))?.params).toEqual([4000, 1001]);
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET shares'))?.params).toEqual([4800, 1001]);
  });

  it('credits compulsory_deposit (liability goes up on a credit)', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'CR', trans_amt: '300', code: 'L1004', mbno: 1001, acc_type: 'CD' }],
      balances: { '1001': 1000 },
    });
    await service.passTransaction('J1');
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))?.params).toEqual([1300, 1001]);
  });

  it('leaves member_balances alone for a CD head line staged as JV (journals created before CD/SHR typing)', async () => {
    const { service, calls } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'DR', trans_amt: '10', code: 'L1004', mbno: 1001, acc_type: 'JV' }],
      balances: { '1001': 200 },
    });
    await service.passTransaction('J1');
    expect(calls.some(({ sql }) => sql.includes('UPDATE member_balances'))).toBe(false);
  });

  it('posts head-only lines with member 0 and payment mode J, and member lines with their member', async () => {
    const { service, calls } = build({
      header: journalHeader({ bankName: 'BOB' }), // a bank/cheque voucher mode must not leak into a journal
      details: [
        { trans_no: 1, trans_type: 'DR', trans_amt: '100', code: 'E1006', mbno: null, acc_type: 'JV' },
        { trans_no: 2, trans_type: 'CR', trans_amt: '100', code: 'A1013', mbno: null, acc_type: 'JV' },
        { trans_no: 3, trans_type: 'DR', trans_amt: '50', code: 'A1047', mbno: 1001, acc_type: 'ALN' },
      ],
      balances: { '1001': 0 },
    });
    await service.passTransaction('J1');
    const ledger = calls.filter(({ sql }) => sql.includes('INSERT INTO ledger'));
    expect(ledger).toHaveLength(3);
    // params: [trans_no, date, type, code, mbno, acc_no, acc_type, amt, voucher, mode, narration, user, ledgerid]
    expect(ledger.map(c => c.params?.[4])).toEqual([0, 0, 1001]);
    expect(ledger.map(c => c.params?.[9])).toEqual(['J', 'J', 'J']);
  });

  it('rejects a journal line without a head code instead of posting to the phantom head GL000', async () => {
    const { service } = build({
      header: journalHeader(),
      details: [{ trans_no: 1, trans_type: 'DR', trans_amt: '10', code: null, mbno: 1001 }],
    });
    await expect(service.passTransaction('J1')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('PassTransactionService receipt and payment cash book', () => {
  it('writes one cash-book line for the explaining head of a receipt', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), voucherType: 'RECEIPT' },
      details: [
        { trans_no: 1, trans_type: 'CR', trans_amt: '100', code: 'A001', acc_type: 'CINH' },
        { trans_no: 2, trans_type: 'DR', trans_amt: '100', code: 'A1001', acc_type: 'CINH' },
      ],
    });

    await service.passTransaction('J1');
    const cash = calls.filter(({ sql }) => sql.includes('INSERT INTO tblcashbook'));
    expect(cash).toHaveLength(1);
    expect(cash[0].params?.slice(2, 6)).toEqual([100, 0, 0, 0]);
  });

  it('writes one payment line for a payment voucher', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), voucherType: 'PAYMENT' },
      details: [
        { trans_no: 1, trans_type: 'DR', trans_amt: '70', code: 'A001' },
        { trans_no: 2, trans_type: 'CR', trans_amt: '70', code: 'A1001' },
      ],
    });

    await service.passTransaction('J1');
    const cash = calls.filter(({ sql }) => sql.includes('INSERT INTO tblcashbook'));
    expect(cash).toHaveLength(1);
    expect(cash[0].params?.slice(2, 6)).toEqual([0, 0, 70, 0]);
  });
});

describe('PassTransactionService reversal', () => {
  it('ES-1146: refuses to reverse an RD/CD year-closing interest voucher', async () => {
    const { service, calls } = build({ header: { ...journalHeader(), status: 'POSTED', remarks: 'RD_CD_INTEREST' } });
    await expect(service.reverseTransaction('J1', 'clerk')).rejects.toThrow(/year-closing interest/);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM ledger'))).toBe(false);
  });

  it('inverts the member balance and clears the voucher for a journal reversal', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), status: 'POSTED' },
      stagedRows: [{ mbno: 1001, code: 'A1002', trans_type: 'CR', trans_amt: '100' }],
      balances: { '1001': 400 },
    });

    await service.reverseTransaction('J1', 'clerk');

    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET regularloan'))?.params).toEqual([500, 1001]);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM ledger'))).toBe(true);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM tblcashbook'))).toBe(true);
    const voucherReset = calls.find(({ sql }) => sql.includes('UPDATE vouchers SET status = \'PENDING\''));
    expect(voucherReset).toBeDefined();
  });

  it('restores compulsory_deposit on reversing a CD-typed journal, but not for an old JV-typed one', async () => {
    const typed = build({
      header: { ...journalHeader(), status: 'POSTED' },
      stagedRows: [{ mbno: 1001, code: 'L1004', trans_type: 'DR', trans_amt: '1000', acc_type: 'CD' }],
      balances: { '1001': 4000 },
    });
    await typed.service.reverseTransaction('J1', 'clerk');
    expect(typed.calls.find(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))?.params).toEqual([5000, 1001]);

    const old = build({
      header: { ...journalHeader(), status: 'POSTED' },
      stagedRows: [{ mbno: 1001, code: 'L1004', trans_type: 'DR', trans_amt: '1000', acc_type: 'JV' }],
      balances: { '1001': 4000 },
    });
    await old.service.reverseTransaction('J1', 'clerk');
    expect(old.calls.some(({ sql }) => sql.includes('UPDATE member_balances'))).toBe(false);
  });

  it('removes the loan, its schedules and the member balance on a disbursement reversal', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' },
      loanMasterRows: [{ mbno: 1001, loantype: 'RLN', loan_amt: '5000' }],
      balances: { '1001': 5000 },
    });

    await service.reverseTransaction('P1');

    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_schedule_versions'))).toBe(true);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_rb_schedule'))).toBe(true);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_master'))).toBe(true);
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET regularloan = COALESCE(regularloan, 0) - $1'))?.params)
      .toEqual([5000, 1001]);
    expect(calls.find(({ sql }) => sql.includes("UPDATE loan_pending SET flg_paid = 'N'"))).toBeDefined();
  });

  it('ES-577: reversing a loan disbursement takes the RD/CD it credited (shortfall, cleared negative RD) out of the member balance again', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' },
      loanMasterRows: [{ mbno: 1001, loantype: 'RLN', loan_amt: '5000' }],
      balances: { '1001': 5000 },
      ledgerRows: [{ mbno: 1001, trans_amt: '2500' }, { mbno: 1001, trans_amt: '300.5' }],
    });
    await service.reverseTransaction('P1');
    const upd = calls.find(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit') && sql.includes('- $1'));
    expect(upd?.params).toEqual([2800.5, '1001']);
    // it is read and applied BEFORE the ledger rows are deleted
    const iUpd = calls.findIndex(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'));
    const iDel = calls.findIndex(({ sql }) => sql.includes('DELETE FROM ledger'));
    expect(iUpd).toBeGreaterThanOrEqual(0); expect(iUpd).toBeLessThan(iDel);
  });

  it('ES-577: the RD shortfall withheld from a loan raises the member RD/CD balance (both result shapes; a missing row is created)', async () => {
    const { service } = build();
    const credit = (svc: any, q: any) => svc.creditRdShortfallToBalance({ query: q }, 1001, 2500);
    const typeOrm = jest.fn().mockResolvedValueOnce([[{ mbno: 1001 }], 1]);       // TypeORM shape [rows, count]
    await credit(service, typeOrm);
    expect(typeOrm).toHaveBeenCalledTimes(1);
    expect(typeOrm.mock.calls[0][0]).toContain('compulsory_deposit = COALESCE(compulsory_deposit, 0) + $1');
    expect(typeOrm.mock.calls[0][1]).toEqual([2500, 1001]);
    const plain = jest.fn().mockResolvedValueOnce([{ mbno: 1001 }]);              // plain rows
    await credit(service, plain);
    expect(plain).toHaveBeenCalledTimes(1);
    const none = jest.fn().mockResolvedValueOnce([[], 0]).mockResolvedValueOnce([]); // no balance row: created
    await credit(service, none);
    expect(none).toHaveBeenCalledTimes(2);
    expect(none.mock.calls[1][0]).toContain('INSERT INTO member_balances (mbno, compulsory_deposit)');
    expect(none.mock.calls[1][1]).toEqual([1001, 2500]);
  });

  it('ES-577: a loan disbursement with no RD/CD credit leaves the RD/CD balance alone on reversal', async () => {
    const { service, calls } = build({
      header: { ...journalHeader(), voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' },
      loanMasterRows: [{ mbno: 1001, loantype: 'RLN', loan_amt: '5000' }],
      balances: { '1001': 5000 },
    });
    await service.reverseTransaction('P1');
    expect(calls.some(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))).toBe(false);
  });

  it('routes a re-agreement voucher to the re-agreement service', async () => {
    const { service, reagreement, calls } = build({
      header: { ...journalHeader(), status: 'POSTED', sourceModule: 'LOAN_REAGREEMENT' },
    });

    const result = await service.reverseTransaction('R1');
    expect(reagreement.reverseInTransaction).toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, reagreement: { reversed: true } });
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM ledger'))).toBe(false);
  });
});

describe('PassTransactionService reversal of a loan disbursement - ES-820 (only an untouched loan can be reversed)', () => {
  const disbursement = (over: Partial<RunnerOptions> = {}) => build({
    header: { ...journalHeader(), voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' },
    loanMasterRows: [{ mbno: 1001, loantype: 'RLN', loan_amt: '5000' }],
    balances: { '1001': 5000 },
    holdTables: true,
    loanState: { mbno: 1001, loantype: 'RLN', absorbed_into: null, repayments: 0 },
    ...over,
  });
  const nothingRemoved = (calls: Call[]) => {
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_master'))).toBe(false);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM ledger'))).toBe(false);
    expect(calls.some(({ sql }) => sql.includes('UPDATE member_balances'))).toBe(false);
  };

  it('refuses when the loan already has repayments, and changes nothing', async () => {
    const { service, calls, qr } = disbursement({ loanState: { mbno: 1001, loantype: 'RLN', absorbed_into: null, repayments: 2 } });
    await expect(service.reverseTransaction('P1')).rejects.toThrow(/already has 2 repayment/);
    nothingRemoved(calls);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
  });

  it('refuses when a later loan has absorbed this one', async () => {
    const { service, calls } = disbursement({ loanState: { mbno: 1001, loantype: 'RLN', absorbed_into: '889999', repayments: 0 } });
    await expect(service.reverseTransaction('P1')).rejects.toThrow(/consolidated into loan 889999/);
    nothingRemoved(calls);
  });

  it('refuses when a repayment voucher is pending or posted for the loan', async () => {
    const { service, calls } = disbursement({ holds: { loan_repayment_holds: [{ voucher_no: 'VCH9', status: 'PENDING' }] } });
    await expect(service.reverseTransaction('P1')).rejects.toThrow(/repayment voucher \(VCH9, PENDING\)/);
    nothingRemoved(calls);
  });

  it('refuses when an early-closure voucher exists for the loan', async () => {
    const { service, calls } = disbursement({ holds: { loan_early_closure_holds: [{ voucher_no: 'VCH8', status: 'POSTED' }] } });
    await expect(service.reverseTransaction('P1')).rejects.toThrow(/early-closure voucher \(VCH8, POSTED\)/);
    nothingRemoved(calls);
  });

  it('looks only at hold rows that are not cancelled, scoped to this loan and member', async () => {
    const { service, calls } = disbursement();
    await service.reverseTransaction('P1');
    const holdQuery = calls.find(({ sql }) => /FROM loan_repayment_holds/.test(sql));
    expect(holdQuery?.sql).toContain("status <> 'CANCELLED'");
    expect(holdQuery?.params).toEqual(['LC1', '1001']);
  });

  it('skips the hold checks when those tables do not exist yet', async () => {
    const { service, calls } = disbursement({ holdTables: false });
    await service.reverseTransaction('P1');
    expect(calls.some(({ sql }) => /FROM loan_repayment_holds/.test(sql))).toBe(false);
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_master'))).toBe(true);
  });

  it('still reverses an untouched loan', async () => {
    const { service, calls, qr } = disbursement();
    await expect(service.reverseTransaction('P1')).resolves.toBeDefined();
    expect(calls.some(({ sql }) => sql.includes('DELETE FROM loan_master'))).toBe(true);
    expect(qr.commitTransaction).toHaveBeenCalled();
  });

  it('does not run the loan checks for a voucher that is not a loan disbursement', async () => {
    const { service, calls } = build({ header: { ...journalHeader(), status: 'POSTED' }, stagedRows: [] });
    await service.reverseTransaction('J1');
    expect(calls.some(({ sql }) => sql.includes('AS repayments'))).toBe(false);
  });
});

describe('PassTransactionService reversal of a consolidating loan disbursement - ES-819', () => {
  const consolidating = (over: Partial<RunnerOptions> = {}) => build({
    header: { ...journalHeader(), voucherType: 'PAYMENT', status: 'POSTED', remarks: 'LOAN_CASE:LC1' },
    loanMasterRows: [{ mbno: 900000003, loantype: 'ALN', loan_amt: '300000' }], // combined principal
    balances: { '900000003': 300000 },
    holdTables: true,
    loanState: { mbno: 900000003, loantype: 'ALN', absorbed_into: null, repayments: 0 },
    oldCases: [{ loancaseno: '889341', payment_date: '2026-12-01' }],
    consolidationRows: [{ principal_amount: '20000', payment_date: '2026-12-09' }],
    ...over,
  });
  const find = (calls: Call[], text: string) => calls.find(({ sql }) => sql.includes(text));

  it('brings the absorbed loan back: balance restored, link cleared, "Consolidated into" row deleted', async () => {
    const { service, calls } = consolidating();
    await service.reverseTransaction('VCH611');

    const del = find(calls, 'DELETE FROM loan_repayment_ledger');
    expect(del?.params).toEqual(['889341', 900000003, 'ALN', 'Consolidated into loan case LC1 (%']);
    const restore = find(calls, 'UPDATE loan_master SET balance = $1, consolidated_into_loancaseno = NULL');
    expect(restore?.params).toEqual([20000, '889341', 900000003, 'ALN']);
    // the old case is restored BEFORE the new case row is deleted
    expect(calls.indexOf(restore!)).toBeLessThan(calls.findIndex(({ sql }) => sql.includes('DELETE FROM loan_master')));
  });

  it('takes back only what Pass added to the member loan balance (new money), not the combined principal', async () => {
    const { service, calls } = consolidating();
    await service.reverseTransaction('VCH611');
    // 300,000 combined - 20,000 folded in from the old case = 280,000 added at Pass; the 20,000 stays
    expect(find(calls, 'UPDATE member_balances SET emergency_loan_balance = COALESCE(emergency_loan_balance, 0) - $1')?.params)
      .toEqual([280000, 900000003]);
  });

  it('puts payroll-lag principal back into the restored balance and keeps the balance maths right', async () => {
    // old balance 20,500, 500 already collected as payroll lag: Pass folded in 20,000, combined = 20,500 + 280,000 - 500
    const { service, calls } = consolidating({ lag: '500', balances: { '900000003': 299500 } });
    await service.reverseTransaction('VCH611');
    expect(find(calls, 'UPDATE loan_master SET balance = $1, consolidated_into_loancaseno = NULL')?.params?.[0]).toBe(20500);
    // Pass added sanctioned - lag = 279,500
    expect(find(calls, 'UPDATE member_balances SET emergency_loan_balance = COALESCE(emergency_loan_balance, 0) - $1')?.params)
      .toEqual([279500, 900000003]);
  });

  it('restores every absorbed loan when more than one was folded in', async () => {
    const { service, calls } = consolidating({
      oldCases: [{ loancaseno: '889341', payment_date: '2026-12-01' }, { loancaseno: '889342', payment_date: '2026-12-02' }],
      consolidationRows: [{ principal_amount: '20000', payment_date: '2026-12-09' }],
      loanMasterRows: [{ mbno: 900000003, loantype: 'ALN', loan_amt: '320000' }],
      balances: { '900000003': 320000 },
    });
    await service.reverseTransaction('VCH611');
    expect(calls.filter(({ sql }) => sql.includes('consolidated_into_loancaseno = NULL'))).toHaveLength(2);
    // 2 x 20,000 folded in: 320,000 - 40,000 = 280,000 added at Pass
    expect(find(calls, 'UPDATE member_balances SET emergency_loan_balance = COALESCE(emergency_loan_balance, 0) - $1')?.params)
      .toEqual([280000, 900000003]);
  });

  it('takes the share shortfall credit back out of member_balances.shares', async () => {
    const { service, calls } = consolidating({ shareRows: [{ mbno: 900000003, trans_amt: '14000' }] });
    await service.reverseTransaction('VCH611');
    expect(find(calls, 'UPDATE member_balances SET shares = COALESCE(shares, 0) - $1')?.params).toEqual([14000, '900000003']);
    // read and applied before the ledger rows are deleted
    expect(calls.findIndex(({ sql }) => sql.includes('SET shares'))).toBeLessThan(calls.findIndex(({ sql }) => sql.includes('DELETE FROM ledger')));
  });

  it('leaves shares alone when no share shortfall was withheld', async () => {
    const { service, calls } = consolidating();
    await service.reverseTransaction('VCH611');
    expect(calls.some(({ sql }) => sql.includes('SET shares'))).toBe(false);
  });

  it('re-activates the Loan Against RD locks Pass released on the old cases', async () => {
    const { service, lien, qr } = consolidating();
    await service.reverseTransaction('VCH611');
    expect(lien.release).toHaveBeenCalledWith('LC1', 'admin', 'DISBURSEMENT REVERSED', qr);
    expect(lien.reinstateConsolidated).toHaveBeenCalledWith('900000003', 'LC1', qr);
    expect(lien.release.mock.invocationCallOrder[0]).toBeLessThan(lien.reinstateConsolidated.mock.invocationCallOrder[0]);
  });

  it('refuses, and changes nothing, when an absorbed loan has lost its "Consolidated into" ledger row', async () => {
    const { service, calls, qr } = consolidating({ consolidationRows: [] });
    await expect(service.reverseTransaction('VCH611')).rejects.toThrow(/"Consolidated into" ledger row is missing/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
    expect(calls.some(({ sql }) => sql.includes('consolidated_into_loancaseno = NULL'))).toBe(false);
  });

  it('a disbursement that consolidated nothing behaves as before: no old-case restore, full loan_amt taken back', async () => {
    const { service, calls } = consolidating({ oldCases: [], loanMasterRows: [{ mbno: 900000003, loantype: 'ALN', loan_amt: '280000' }], balances: { '900000003': 280000 } });
    await service.reverseTransaction('VCH611');
    expect(calls.some(({ sql }) => sql.includes('consolidated_into_loancaseno = NULL'))).toBe(false);
    expect(find(calls, 'UPDATE member_balances SET emergency_loan_balance = COALESCE(emergency_loan_balance, 0) - $1')?.params)
      .toEqual([280000, 900000003]);
  });
});

describe('RdLienService.reinstateConsolidated - ES-819', () => {
  it('re-activates only the member locks released with the reason "CONSOLIDATED INTO <new case>"', async () => {
    const { RdLienService } = await import('../../../src/modules/rd/services/rd-lien.service');
    const svc = new RdLienService({} as any, {} as any, {} as any);
    const query = jest.fn().mockResolvedValue([]);
    await svc.reinstateConsolidated('900000003', 'LC1', { query } as any);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("SET status = 'ACTIVE', released_at = NULL, released_by = NULL, release_reason = NULL");
    expect(sql).toContain("status = 'RELEASED' AND release_reason = $2");
    expect(params).toEqual(['900000003', 'CONSOLIDATED INTO LC1']);
  });
});

describe('PassTransactionService member balance rules at Pass (ES-835 / 836 / 837 / 838)', () => {
  const payment = (details: any[], balances: Record<string, number>) => build({
    header: { ...journalHeader(), voucherType: 'PAYMENT', memberId: 1001 },
    details, balances,
  });
  const receipt = (details: any[], balances: Record<string, number>) => build({
    header: { ...journalHeader(), voucherType: 'RECEIPT', memberId: 1001 },
    details, balances,
  });

  it('ES-835: a receipt of MD (L1002) and MD1 (L1045) raises the stored FRS balance', async () => {
    const { service, calls } = receipt([
      { trans_no: 1, trans_type: 'CR', trans_amt: '500', code: 'L1002', mbno: 1001, acc_type: 'MD' },
      { trans_no: 2, trans_type: 'CR', trans_amt: '300', code: 'L1045', mbno: 1001, acc_type: 'MD1' },
      { trans_no: 3, trans_type: 'DR', trans_amt: '800', code: 'A1001', acc_type: 'CINH' },
    ], { '1001': 0 });
    await service.passTransaction('J1');
    const ups = calls.filter(({ sql }) => sql.includes('UPDATE member_balances SET frsbalance'));
    expect(ups.map((c) => c.params)).toEqual([[500, 1001], [300, 1001]]) // the mock does not carry the first update over to the second read;
  });

  it('ES-836: a member with no balance row gets one and the deposit is stored', async () => {
    const { service, calls } = receipt([
      { trans_no: 1, trans_type: 'CR', trans_amt: '1000', code: 'L1004', mbno: 1001, acc_type: 'CD' },
      { trans_no: 2, trans_type: 'DR', trans_amt: '1000', code: 'A1001', acc_type: 'CINH' },
    ], {});
    await service.passTransaction('J1');
    expect(calls.some(({ sql }) => sql.includes('INSERT INTO member_balances (mbno)'))).toBe(true);
    expect(calls.find(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))?.params).toEqual([1000, 1001]);
  });

  it('ES-837: a payment of more CD than the member holds is refused and nothing is posted as passed', async () => {
    const { service, calls, qr } = payment([
      { trans_no: 1, trans_type: 'DR', trans_amt: '5000', code: 'L1004', mbno: 1001, acc_type: 'CD' },
      { trans_no: 2, trans_type: 'CR', trans_amt: '5000', code: 'A1001', acc_type: 'CINH' },
    ], { '1001': 1500 });
    await expect(service.passTransaction('J1')).rejects.toThrow(/holds only ₹1500.00/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.commitTransaction).not.toHaveBeenCalled();
    expect(calls.some(({ sql }) => sql.includes('UPDATE member_balances SET compulsory_deposit'))).toBe(false);
  });

  it('ES-837: reversing a deposit the member has since paid out is refused', async () => {
    const { service, qr } = build({
      header: { ...journalHeader(), voucherType: 'RECEIPT', status: 'POSTED', memberId: 1001 },
      stagedRows: [{ mbno: 1001, code: 'L1004', trans_type: 'CR', trans_amt: '1000', acc_type: 'CD' }],
      balances: { '1001': 200 },
    });
    await expect(service.reverseTransaction('J1')).rejects.toThrow(/cannot be reversed: member 1001 holds only/);
    expect(qr.commitTransaction).not.toHaveBeenCalled();
  });
});
