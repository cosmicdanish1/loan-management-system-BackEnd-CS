import { BadRequestException } from '@nestjs/common';
import { DepositReportsService } from '../../../src/modules/report/services-v2/deposit-reports.service';
import { ReportV2Controller } from '../../../src/modules/report/report-v2.controller';

// ES-592: Pass Book Printing must return depositRows/loanRows/tracking, and the reset and
// update-tracking endpoints must exist and write (upsert) bank_passbook.

describe('Pass Book Printing (ES-592)', () => {
  let service: DepositReportsService;
  let dataSource: any;

  beforeEach(() => {
    dataSource = { query: jest.fn() };
    service = new DepositReportsService(dataSource);
  });

  describe('getPassBookPrinting', () => {
    const depositRow = { transDate: '2026-01-05', vchrNo: 'V1', SH_Dr_Amt: 0, SH_Cr_Amt: 100, maxLedgerId: '50' };
    const loanRow = { transDate: '2026-01-06', vchrNo: 'V2', RLN_Dr_Amt: 0, RLN_Cr_Amt: 500, maxLedgerId: '60' };

    function mockQueries(tracking: any[]) {
      dataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('information_schema.columns')) return [];
        if (sql.includes('FROM member_master')) return [{ memberNo: '610024249', memberName: 'Test Member' }];
        if (sql.includes('FROM bank_passbook')) return tracking;
        if (sql.includes("code IN ('L1001'")) return [depositRow];
        if (sql.includes("acc_type IN ('RLN'")) return [loanRow];
        return [];
      });
    }

    it('returns the shape the screen expects, with rows from the ledger', async () => {
      mockQueries([]);
      const res = await service.getPassBookPrinting({ memberNo: '610024249' });
      expect(Object.keys(res)).toEqual(expect.arrayContaining([
        'memberDetails', 'depositTracking', 'loanTracking', 'allTracking',
        'depositRows', 'loanRows', 'totalDepositRows', 'totalLoanRows',
      ]));
      expect(res.depositRows).toHaveLength(1);
      expect(res.loanRows).toHaveLength(1);
      expect(res.totalDepositRows).toBe(1);
      expect(res.totalLoanRows).toBe(1);
      expect(res.depositTracking).toBeNull();
      expect(res.loanTracking).toBeNull();
    });

    it('with no tracking row every ledger row is pending (ledgerid > 0)', async () => {
      mockQueries([]);
      await service.getPassBookPrinting({ memberNo: '610024249' });
      const calls = dataSource.query.mock.calls;
      const dep = calls.find((c: any[]) => String(c[0]).includes("code IN ('L1001'"));
      const loan = calls.find((c: any[]) => String(c[0]).includes("acc_type IN ('RLN'"));
      expect(dep[1]).toEqual(['610024249', 0, []]);
      expect(loan[1]).toEqual(['610024249', 0, []]);
    });

    it('resumes after the last printed ledger id per passbook type', async () => {
      mockQueries([
        { accountType: 'D', ledgerId: '900', lastLineNo: 4 },
        { accountType: 'L', ledgerId: '700', lastLineNo: 2 },
      ]);
      const res = await service.getPassBookPrinting({ memberNo: '610024249' });
      expect(res.depositTracking.ledgerId).toBe('900');
      expect(res.loanTracking.ledgerId).toBe('700');
      const calls = dataSource.query.mock.calls;
      expect(calls.find((c: any[]) => String(c[0]).includes("code IN ('L1001'"))[1]).toEqual(['610024249', 900, []]);
      expect(calls.find((c: any[]) => String(c[0]).includes("acc_type IN ('RLN'"))[1]).toEqual(['610024249', 700, []]);
    });

    it('does not read the demo fixed_deposits / recurring_deposits tables', async () => {
      mockQueries([]);
      await service.getPassBookPrinting({ memberNo: '610024249' });
      const all = dataSource.query.mock.calls.map((c: any[]) => String(c[0])).join('\n');
      expect(all).not.toMatch(/fixed_deposits|recurring_deposits/);
    });
  });

  describe('resetPassbookPrinting', () => {
    it('upserts ledgerid=0 and lastlineno=0 for the given type', async () => {
      dataSource.query.mockResolvedValue([]);
      const res = await service.resetPassbookPrinting(' 610024249 ', 'D');
      expect(res.success).toBe(true);
      const writes = dataSource.query.mock.calls.filter((c: any[]) => /INSERT INTO bank_passbook/.test(c[0]));
      expect(writes).toHaveLength(1);
      const [sql, params] = writes[0];
      expect(sql).toMatch(/INSERT INTO bank_passbook/);
      expect(sql).toMatch(/ON CONFLICT \(account_number, accounttype\) DO UPDATE/);
      expect(sql).toMatch(/ledgerid = 0, lastlineno = 0/);
      expect(params).toEqual(['610024249', 'D']);
    });

    it('resets both deposit and loan when no type is given', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.resetPassbookPrinting('610024249');
      const writes = dataSource.query.mock.calls.filter((c: any[]) => /INSERT INTO bank_passbook/.test(c[0]));
      expect(writes.map((c: any[]) => c[1][1])).toEqual(['D', 'L']);
    });

    it('also forgets the rows printed above the number once the column exists (ES-1312)', async () => {
      dataSource.query.mockImplementation(async (sql: string) => (/information_schema/.test(sql) ? [{}] : []));
      await service.resetPassbookPrinting('610024249', 'D');
      const write = dataSource.query.mock.calls.find((c: any[]) => /INSERT INTO bank_passbook/.test(c[0]));
      expect(write[0]).toMatch(/printed_ledger_ids = '\{\}'/);
    });
  });

  describe('updatePassbookTracking', () => {
    it('upserts the last printed ledger id and line number', async () => {
      dataSource.query.mockResolvedValue([]);
      const res = await service.updatePassbookTracking('610024249', 'L', 777, 9);
      expect(res).toEqual({ success: true });
      const [sql, params] = dataSource.query.mock.calls[0];
      expect(sql).toMatch(/INSERT INTO bank_passbook/);
      expect(sql).toMatch(/ON CONFLICT \(account_number, accounttype\) DO UPDATE/);
      expect(params).toEqual(['610024249', 'L', 777, 9]);
      expect(sql).toMatch(/GREATEST\(bank_passbook\.ledgerid, EXCLUDED\.ledgerid\)/); // ES-1312: never moves back
    });

    // A small stand-in for the ledger and the print record: rows in the order they print (by date), numbers not in that order.
    describe('ES-1312: rows print in date order, ledger numbers are in another order', () => {
      const ledger = [10, 40, 20, 30, 50];
      let record: { ledgerId: number; printedIds: number[] | null } | undefined;
      const run = (hasColumn: boolean) => {
        record = undefined;
        const query = jest.fn(async (sql: string, p: any[] = []) => {
          if (/information_schema/.test(sql)) return hasColumn ? [{}] : [];
          if (/FOR UPDATE/.test(sql)) return record ? [record] : [];
          if (/ledgerid = ANY/.test(sql)) return ledger.filter((id) => p[1].includes(id)).map((id) => ({ id }));
          if (/MIN\(ledgerid\)/.test(sql)) {
            const open = ledger.filter((id) => id > p[1] && !p[2].includes(id));
            return [{ id: open.length ? Math.min(...open) : null }];
          }
          if (/INSERT INTO bank_passbook/.test(sql)) record = { ledgerId: p[2], printedIds: hasColumn ? p[4] : null };
          return [];
        });
        dataSource.transaction = (work: any) => work({ query });
      };
      const pending = () => ledger.filter((id) => id > (record?.ledgerId ?? 0) && !(record?.printedIds ?? []).includes(id));

      it('a stopped print leaves exactly the unprinted rows pending', async () => {
        run(true);
        await service.updatePassbookTracking('1', 'D', 40, 2, [10, 40]);
        expect(record).toEqual({ ledgerId: 19, printedIds: [40] });
        expect(pending()).toEqual([20, 30, 50]);
      });

      it('nothing is pending after the last page, and new rows are', async () => {
        run(true);
        await service.updatePassbookTracking('1', 'D', 40, 2, [10, 40]);
        await service.updatePassbookTracking('1', 'D', 40, 4, [20, 30]);
        expect(pending()).toEqual([50]);
        await service.updatePassbookTracking('1', 'D', 50, 5, [50]);
        expect(record).toEqual({ ledgerId: 50, printedIds: [] });
      });

      it('rows of another member are not counted as printed', async () => {
        run(true);
        await service.updatePassbookTracking('1', 'D', 999, 1, [10, 999]);
        expect(record).toEqual({ ledgerId: 10, printedIds: [] });
      });

      it('before the migration a full print still leaves nothing pending', async () => {
        run(false);
        await service.updatePassbookTracking('1', 'D', 50, 3, [10, 40, 50]);
        await service.updatePassbookTracking('1', 'D', 50, 5, [20, 30]);
        expect(record!.ledgerId).toBe(50);
        expect(pending()).toEqual([]);
      });
    });
  });

  describe('controller routes', () => {
    const route = (name: string) => {
      const proto: any = ReportV2Controller.prototype;
      return {
        path: Reflect.getMetadata('path', proto[name]),
        method: Reflect.getMetadata('method', proto[name]),
      };
    };

    it('is mounted at "reports" (so the frontend must call /reports/..., not /report/...)', () => {
      expect(Reflect.getMetadata('path', ReportV2Controller)).toBe('reports');
    });

    it('exposes the three passbook routes', () => {
      expect(route('getPassBookPrinting').path).toBe('passbook-printing');
      expect(route('resetPassbookPrinting').path).toBe('passbook-reset');
      expect(route('updatePassbookTracking').path).toBe('passbook-update-tracking');
    });

    it('rejects reset and update-tracking without the required fields', async () => {
      const controller: any = Object.create(ReportV2Controller.prototype);
      controller.depositReports = service;
      await expect(controller.resetPassbookPrinting({} as any)).rejects.toThrow(BadRequestException);
      await expect(controller.updatePassbookTracking({ memberNo: '1' } as any)).rejects.toThrow(BadRequestException);
      const ok = { memberNo: '1', accountType: 'D', lastLedgerId: 1, lastLineNo: 1 };
      for (const ledgerIds of ['1', ['1'], [0], [1.5], [3000000000], Array(5001).fill(1)] as any[]) {
        await expect(controller.updatePassbookTracking({ ...ok, ledgerIds })).rejects.toThrow(BadRequestException);
      }
    });
  });
});
