import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { logCaught } from '../../../common/logging/log-caught';
import { DataSource } from 'typeorm';
import { Gate, singleFlight } from '../../../common/concurrency/single-flight';
import { HEAD_BALANCES_SELECT, HEAD_BALANCES_SELECT_AS_ON } from '../../utilities/head-balances.sql';

@Injectable()
export class FinancialStatementsService {
    private readonly logger = new Logger(FinancialStatementsService.name);
    constructor(private readonly dataSource: DataSource) { }

    /**
     * Get all report schedules by type
     */
    async getAllReportSchedules(type?: string) {
        const query = `
      SELECT id, schedule_name, template_name, report_type, created_at 
      FROM report_schedule_header 
      WHERE ($1::text IS NULL OR report_type = $1)
      ORDER BY id DESC
    `;
        const result = await this.dataSource.query(query, [type]);
        return { success: true, data: result };
    }

    /**
     * Get schedule details by ID
     */
    async getReportScheduleDetails(id: number) {
        const headerQuery = `SELECT * FROM report_schedule_header WHERE id = $1`;
        const detailsQuery = `SELECT * FROM report_schedule_details WHERE schedule_id = $1 ORDER BY id ASC`;

        const header = await this.dataSource.query(headerQuery, [id]);
        if (header.length === 0) {
            return { success: false, error: 'Schedule not found' };
        }

        const details = await this.dataSource.query(detailsQuery, [id]);
        return {
            success: true,
            data: {
                ...header[0],
                details
            }
        };
    }

    /**
     * Create a new report schedule
     */
    async createReportSchedule(dto: {
        schedule_name: string;
        template_name: string;
        report_type: string;
        details: { particulars: string; code_from: string; code_to: string }[];
        id?: number;
    }) {
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            let scheduleId = dto.id;

            if (scheduleId) {
                // Update existing header
                await queryRunner.query(
                    `UPDATE report_schedule_header SET schedule_name = $1, template_name = $2, report_type = $3, updated_at = NOW() WHERE id = $4`,
                    [dto.schedule_name, dto.template_name, dto.report_type, scheduleId]
                );
                // Delete existing details
                await queryRunner.query(`DELETE FROM report_schedule_details WHERE schedule_id = $1`, [scheduleId]);
            } else {
                // Insert new header
                const result = await queryRunner.query(
                    `INSERT INTO report_schedule_header (schedule_name, template_name, report_type, created_at, updated_at) 
           VALUES ($1, $2, $3, NOW(), NOW()) RETURNING id`,
                    [dto.schedule_name, dto.template_name, dto.report_type]
                );
                scheduleId = result[0].id;
            }

            // Insert details
            if (dto.details && dto.details.length > 0) {
                // Construct bulk insert safely? TypeORM doesn't support bulk insert with raw query easily for variable length.
                // We'll loop for now, it's metadata, not high volume.
                for (const detail of dto.details) {
                    await queryRunner.query(
                        `INSERT INTO report_schedule_details (schedule_id, particulars, code_from, code_to) VALUES ($1, $2, $3, $4)`,
                        [scheduleId, detail.particulars, detail.code_from, detail.code_to]
                    );
                }
            }

            await queryRunner.commitTransaction();
            return { success: true, data: { id: scheduleId } };
        } catch (error) {
            await queryRunner.rollbackTransaction();
            logCaught(this.logger, 'Creating schedule failed', error);
            return { success: false, error: 'Failed to create schedule' };
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Execute a report schedule (Trial Balance, PL, BS)
     * Calculates totals from tblcashbook based on defined ranges
     */
    async executeReportSchedule(dto: {
        scheduleId: number;
        fromDate: string;
        toDate: string;
        financialYearStart: string;
    }) {
        const { scheduleId, fromDate, toDate, financialYearStart } = dto;

        // 1. Get Schedule Details
        const scheduleDetails = await this.dataSource.query(
            `SELECT * FROM report_schedule_details WHERE schedule_id = $1 ORDER BY id ASC`,
            [scheduleId]
        );

        if (!scheduleDetails || scheduleDetails.length === 0) {
            return { success: false, error: 'Schedule details not found' };
        }

        // 2. Get Society Info (Mock or Fetch)
        const societyInfo = {
            name: 'ESPAT EMPLOYEES CO-OP CREDIT SOCIETY',
            address: 'Report Generated Systematically'
        };

        // 3. Calculate Totals for each line item
        const lineItems = [];
        let grandTotals = {
            currentReceipts: 0,
            currentPayments: 0,
            currentBalance: 0,
            progressiveReceipts: 0,
            progressivePayments: 0,
            progressiveBalance: 0
        };

        for (const item of scheduleDetails) {
            // Logic: Sum(cash receipts + transfer receipts) and Sum(cash payments + transfer payments)
            // Grouped by the code range provided.

            const query = `
        SELECT
          SUM(CASE WHEN trans_date >= $1 AND trans_date <= $2 THEN COALESCE(pcash, 0) + COALESCE(ptransfer, 0) ELSE 0 END) as cur_payments,
          SUM(CASE WHEN trans_date >= $1 AND trans_date <= $2 THEN COALESCE(rcash, 0) + COALESCE(rtransfer, 0) ELSE 0 END) as cur_receipts,
          SUM(CASE WHEN trans_date >= $3 AND trans_date <= $2 THEN COALESCE(pcash, 0) + COALESCE(ptransfer, 0) ELSE 0 END) as prog_payments,
          SUM(CASE WHEN trans_date >= $3 AND trans_date <= $2 THEN COALESCE(rcash, 0) + COALESCE(rtransfer, 0) ELSE 0 END) as prog_receipts
        FROM tblcashbook
        WHERE headcode >= $4 AND headcode <= $5
      `;

            const result = await this.dataSource.query(query, [
                fromDate,
                toDate,
                financialYearStart,
                item.code_from,
                item.code_to
            ]);

            const row = result[0];

            const currentReceipts = parseFloat(row.cur_receipts || 0);
            const currentPayments = parseFloat(row.cur_payments || 0);
            const progReceipts = parseFloat(row.prog_receipts || 0);
            const progPayments = parseFloat(row.prog_payments || 0);

            // Balance calculation depends on report type usually, but generic balance is (Receipts - Payments) or (Payments - Receipts) depending on asset/liability
            // For Trial Balance, usually Dr (Payments) vs Cr (Receipts).
            // Let's assume standard: Receipts - Payments (Positive = Credit Balance / Income, Negative = Debit Balance / Expense)
            // Actually in Trial Balance: 
            // Debit Balance = Expenses + Assets
            // Credit Balance = Income + Liabilities
            // We return raw R/P and let frontend display. 
            // The "Balance" here will be Net Flow. 
            // Ideally we should know if it's Dr or Cr, but for simplicity: Receipts - Payments

            const currentBalance = currentReceipts - currentPayments;
            const progressiveBalance = progReceipts - progPayments;

            lineItems.push({
                particulars: item.particulars,
                codeFrom: item.code_from,
                codeTo: item.code_to,
                current: {
                    receipts: currentReceipts,
                    payments: currentPayments,
                    balance: currentBalance
                },
                progressive: {
                    receipts: progReceipts,
                    payments: progPayments,
                    balance: progressiveBalance
                }
            });

            // Update Grand Totals
            grandTotals.currentReceipts += currentReceipts;
            grandTotals.currentPayments += currentPayments;
            grandTotals.currentBalance += currentBalance;
            grandTotals.progressiveReceipts += progReceipts;
            grandTotals.progressivePayments += progPayments;
            grandTotals.progressiveBalance += progressiveBalance;
        }

        return {
            success: true,
            data: {
                societyName: societyInfo.name,
                societyAddress: societyInfo.address,
                lineItems,
                grandTotals
            }
        };
    }

    /**
     * Get Balance Sheet data
     */
    // ES-267: the balance sheet scans the whole ledger (about 1.4 s alone). Ten people opening it together took 10 s each
    // and 30 together used up the database connection pool, so unrelated screens failed too. Now (1) callers asking for
    // the same sheet at the same moment share ONE query (nothing is kept afterwards, so the data is never stale),
    // (2) at most 3 different sheets are computed at once, the rest queue, and (3) the ledger is read once per sheet
    // instead of twice.
    private static readonly balanceSheetGate = new Gate(3);

    async getBalanceSheet(asOnDate?: string, includeZeroClosing = true, includeZeroTransaction = true) {
        // ES-332: a date that is given but is not a real YYYY-MM-DD date was silently ignored (the sheet came back for
        // "today" with a 200). It is now refused.
        const given = asOnDate !== undefined && asOnDate !== null && String(asOnDate).trim() !== '';
        const hasDate = given && /^\d{4}-\d{2}-\d{2}$/.test(String(asOnDate)) && !Number.isNaN(Date.parse(String(asOnDate)));
        if (given && !hasDate) throw new BadRequestException('asOnDate must be a valid date in YYYY-MM-DD format.');
        const key = `balance-sheet|${hasDate ? asOnDate : 'today'}|${includeZeroClosing}|${includeZeroTransaction}`;
        return singleFlight(key, () => FinancialStatementsService.balanceSheetGate.run(
            () => this.computeBalanceSheet(hasDate ? String(asOnDate) : undefined, includeZeroClosing, includeZeroTransaction),
        ), 1500);
    }

    /**
     * Profit & Loss for a period (the legacy "Profit and Loss" tab of P & L / Balance Sheet). Built from the ledger:
     * income heads (I...) = credit - debit and expense heads (E...) = debit - credit of the legs dated inside
     * From..To; surplus = income - expense, deficit when negative. A head with children is listed only when it has
     * postings of its own (as in the head balances), the root and the section roots are left out. With
     * includeZeroTransaction = false the heads without a posting in the period are hidden.
     */
    async getProfitLoss(fromDate: string, toDate: string, includeZeroTransaction = true) {
        const real = (d: unknown) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
        if (!real(fromDate) || !real(toDate)) throw new BadRequestException('fromDate and toDate must be valid dates in YYYY-MM-DD format.');
        if (fromDate > toDate) throw new BadRequestException('fromDate cannot be after toDate.');

        const rows = await this.dataSource.query(`
            SELECT hm.code AS head_code, hm.head_name AS head_name,
                   COALESCE(l.total_dr, 0) AS debit, COALESCE(l.total_cr, 0) AS credit, (l.code IS NOT NULL) AS has_movement
              FROM headmaster hm
              LEFT JOIN (
                SELECT code,
                       SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('DR', 'P') THEN CAST(trans_amt AS numeric) ELSE 0 END) AS total_dr,
                       SUM(CASE WHEN UPPER(TRIM(trans_type)) IN ('CR', 'R') THEN CAST(trans_amt AS numeric) ELSE 0 END) AS total_cr
                  FROM ledger
                 WHERE trans_date::date >= $1::date AND trans_date::date <= $2::date
                 GROUP BY code
              ) l ON l.code = hm.code
             WHERE (hm.code LIKE 'I%' OR hm.code LIKE 'E%')
               AND hm.code <> 'M1000'
               AND COALESCE(hm.pflag, '') <> 'R'
               AND hm.parent_code IS NOT NULL AND hm.parent_code NOT IN ('', '0')
               AND (NOT EXISTS (SELECT 1 FROM headmaster child WHERE child.parent_code = hm.code) OR l.code IS NOT NULL)
             ORDER BY hm.code
        `, [fromDate, toDate]);

        const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
        const income: Array<{ headCode: string; headName: string; amount: number }> = [];
        const expenses: Array<{ headCode: string; headName: string; amount: number }> = [];
        for (const r of rows) {
            if (!includeZeroTransaction && !r.has_movement) continue;
            const debit = parseFloat(r.debit) || 0;
            const credit = parseFloat(r.credit) || 0;
            const isIncome = String(r.head_code).startsWith('I');
            const line = { headCode: r.head_code, headName: r.head_name, amount: round2(isIncome ? credit - debit : debit - credit) };
            (isIncome ? income : expenses).push(line);
        }
        const totalIncome = round2(income.reduce((s, r) => s + r.amount, 0));
        const totalExpense = round2(expenses.reduce((s, r) => s + r.amount, 0));
        const netResult = round2(totalIncome - totalExpense);
        return {
            success: true,
            data: {
                fromDate,
                toDate,
                income,
                expenses,
                totals: { totalIncome, totalExpense, netResult, result: netResult >= 0 ? 'SURPLUS' : 'DEFICIT' },
            },
        };
    }

    private async computeBalanceSheet(asOnDate: string | undefined, includeZeroClosing: boolean, includeZeroTransaction: boolean) {
        const hasDate = asOnDate !== undefined;
        const base = hasDate ? HEAD_BALANCES_SELECT_AS_ON(1) : HEAD_BALANCES_SELECT;
        const query = `
            SELECT
                head_code,
                head_name,
                opening_balance,
                debit,
                credit,
                closingbalance,
                maincd
            FROM (${base}) live
            ORDER BY maincd, head_code
        `;

        const allRows = await this.dataSource.query(query, hasDate ? [asOnDate] : []);

        // ES-332: income (I) and expense (E) heads are not listed on a balance sheet, but their net result must be:
        // assets = liabilities + (income - expense) until the year-end transfer moves it to the reserve. Without it the
        // two sides can never agree. It is summed over ALL heads (not the zero-suppressed list below), so the display
        // filters cannot change the result.
        const netRaw = allRows.reduce((sum: number, r: any) => {
            const closing = parseFloat(r.closingbalance) || 0;
            return sum + (r.maincd === 3 ? closing : r.maincd === 4 ? -closing : 0);
        }, 0);
        const netResult = Math.round(netRaw * 100) / 100;

        // "Suppress A/c with Zero Closing Balance" / "Zero Transaction A/c" (no debit and no credit)
        const result = allRows.filter((r: any) => {
            if (!includeZeroClosing && !(Math.abs(parseFloat(r.closingbalance) || 0) > 0.004)) return false;
            if (!includeZeroTransaction && !((parseFloat(r.debit) || 0) !== 0 || (parseFloat(r.credit) || 0) !== 0)) return false;
            return true;
        });

        // Group by main categories
        const liabilities = result.filter((item: any) => item.maincd === 1);
        const assets = result.filter((item: any) => item.maincd === 2);

        // Natural-side figures: the head query stores a credit-normal opening balance as a negative number, which made
        // "opening + credit - debit = closing" fail for every liability row. The sheet shows the opening on the same
        // side as the closing.
        const rowOf = (item: any, creditSide: boolean) => ({
            headCode: item.head_code,
            headName: item.head_name,
            openingBalance: (creditSide ? -1 : 1) * (parseFloat(item.opening_balance) || 0),
            debit: parseFloat(item.debit) || 0,
            credit: parseFloat(item.credit) || 0,
            closingBalance: parseFloat(item.closingbalance) || 0,
        });
        const liabilityRows = liabilities.map((item: any) => rowOf(item, true));
        const assetRows = assets.map((item: any) => rowOf(item, false));

        // The period result: a surplus is a liability to the members, a deficit is carried on the asset side.
        if (Math.abs(netResult) > 0.004) {
            const line = {
                headCode: 'PL-NET',
                headName: netResult >= 0 ? 'NET SURPLUS (INCOME - EXPENSE, NOT YET TRANSFERRED)' : 'NET DEFICIT (EXPENSE - INCOME, NOT YET TRANSFERRED)',
                openingBalance: 0,
                debit: 0,
                credit: 0,
                closingBalance: Math.abs(netResult),
            };
            (netResult >= 0 ? liabilityRows : assetRows).push(line);
        }

        // Calculate totals
        const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
        // ES-979: the suppress options only hide rows; heads that carry an opening balance but no movement still belong in
        // the totals, so the totals are summed over ALL heads of each side (plus the period-result line), not the shown rows.
        const sideTotal = (maincd: number) => allRows
            .filter((r: any) => r.maincd === maincd)
            .reduce((sum: number, r: any) => sum + (parseFloat(r.closingbalance) || 0), 0);
        const netLine = Math.abs(netResult) > 0.004 ? Math.abs(netResult) : 0;
        const totalLiabilities = round2(sideTotal(1) + (netResult >= 0 ? netLine : 0));
        const totalAssets = round2(sideTotal(2) + (netResult < 0 ? netLine : 0));

        return {
            success: true,
            data: {
                liabilities: liabilityRows,
                assets: assetRows,
                totals: {
                    totalLiabilities,
                    totalAssets,
                    netResult,
                    difference: round2(totalAssets - totalLiabilities),
                },
            },
        };
    }
}
