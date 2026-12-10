import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactions } from '../cashbook/entities/transactions.entity';
import { HeadMaster } from './entities/head-master.entity';
import { ReportHeadOrderService } from '../report-head-order/report-head-order.service';
import { isCreditType, CREDIT_TYPES_SQL, DEBIT_TYPES_SQL, cashOpeningSql } from '../report/services-v2/ledger-types';
import {
  GetConsolidationDto,
} from './dto/consolidation.dto';

@Injectable()
export class ConsolidationService {
  private readonly logger = new Logger(ConsolidationService.name);

  constructor(
    @InjectRepository(Transactions)
    private transactionsRepository: Repository<Transactions>,
    @InjectRepository(HeadMaster)
    private headMasterRepository: Repository<HeadMaster>,
    private headOrder: ReportHeadOrderService,
  ) { }

  /**
   * Consolidation of the day's accounts, exactly as the legacy screen (checked against the legacy on 14-Nov and 20-Aug-2026):
   *
   * - Rows: EVERY ledger leg of the day, one per ledger id, in every mode (cash, bank, journal) and including the
   *   Cash-In-Hand head itself. CR legs are listed under RECEIPT and DR legs under PAYMENT, so a cash payment shows
   *   under RECEIPT and a cash receipt under PAYMENT, as the legacy does (ES-701).
   * - Inside each head the lines are per OFFICE ("1 BHILAI", "2 POWER HOUSE"), from the member's office, and
   *   "Miscellineous" for legs that have no member. The code column carries the office number.
   * - Total Receipt = all CR legs and Total Payment = all DR legs (equal when the day balances);
   *   Total Cash = Opening + Total Receipt; Closing = Total Cash - Total Payment, so it equals the opening on a balanced
   *   day. The opening is the Cash-In-Hand position before the day (head opening balance + ledger).
   * - The real cash movement of the day (A1001 only) is kept in cashReceipts / cashPayments / cashClosingBalance.
   * - The day is matched on the calendar-date string (ledger.trans_date has no time zone).
   * - Heads keep the order set in Report Head Order.
   */
  async getConsolidationReport(dto: GetConsolidationDto): Promise<any> {
    try {
      const reportDate = String(dto.date).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
        throw new Error(`Invalid consolidation date: ${dto.date}`);
      }

      const rows = await this.transactionsRepository.query(`
        SELECT
          l.ledgerid,
          l.code                                                  AS head_code,
          COALESCE(h.head_name, l.code)                           AS head_name,
          l.trans_type,
          CAST(l.trans_amt AS numeric)                            AS amount,
          CAST(l.mbno AS text)                                    AS mb_no,
          CAST(m.officeno AS text)                                AS office_no,
          d.name                                                  AS office_name
        FROM ledger l
        LEFT JOIN headmaster      h  ON h.code   = l.code
        -- ES-981: ledgerid is not unique, so legs are never de-duplicated on it. The joins below are made
        -- one-row-at-most (LATERAL ... LIMIT 1) so a member or an office with several rows cannot multiply a leg.
        LEFT JOIN LATERAL (
          SELECT mm.officeno FROM member_master mm
          WHERE CAST(mm.mbno AS text) = CAST(l.mbno AS text) ORDER BY mm.officeno LIMIT 1
        ) m ON true
        LEFT JOIN LATERAL (
          SELECT dm.name FROM division_master dm
          WHERE CAST(dm.officeno AS text) = CAST(m.officeno AS text) ORDER BY dm.wingno LIMIT 1
        ) d ON true
        WHERE l.trans_date::date = $1::date
          AND l.code IS NOT NULL AND TRIM(l.code) != ''
        ORDER BY l.ledgerid, l.code, l.trans_type
      `, [reportDate]);

      const openingResult = await this.transactionsRepository.query(cashOpeningSql(), [reportDate]);
      const openingBalance = parseFloat(openingResult[0]?.balance) || 0;

      const cashMoveResult = await this.transactionsRepository.query(`
        SELECT
          SUM(CASE WHEN trans_type IN ${DEBIT_TYPES_SQL} THEN CAST(trans_amt AS numeric) ELSE 0 END) AS cash_in,
          SUM(CASE WHEN trans_type IN ${CREDIT_TYPES_SQL} THEN CAST(trans_amt AS numeric) ELSE 0 END) AS cash_out
        FROM ledger
        WHERE trans_date::date = $1::date AND code = 'A1001'
      `, [reportDate]);
      const totalCashReceipts = parseFloat(cashMoveResult[0]?.cash_in) || 0;
      const totalCashPayments = parseFloat(cashMoveResult[0]?.cash_out) || 0;

      // CR (or legacy R) legs are receipts, DR (or legacy P) legs are payments. Inside each head, one line per member
      // ('Miscellineous' when the leg has no member).
      type Group = { headCode: string; headName: string; total: number; subEntries: Map<string, { mbNo: string; memberName: string; amount: number }> };
      const receiptMap = new Map<string, Group>();
      const paymentMap = new Map<string, Group>();

      for (const row of rows) {
        const amt = parseFloat(row.amount) || 0;
        const map = isCreditType(row.trans_type) ? receiptMap : paymentMap; // legacy R = receipt, P = payment

        let group = map.get(row.head_code);
        if (!group) {
          group = { headCode: row.head_code, headName: row.head_name || row.head_code, total: 0, subEntries: new Map() };
          map.set(row.head_code, group);
        }
        group.total += amt;

        // One line per office; a leg without a member (or whose member has no office) is "Miscellineous"
        const hasMember = !!row.mb_no && row.mb_no !== '0' && row.mb_no !== 'null';
        const officeNo = hasMember && row.office_no && row.office_no !== 'null' ? String(row.office_no).trim() : '';
        const subKey = officeNo || 'MISC';
        const label = officeNo ? (String(row.office_name ?? '').trim() || `Office ${officeNo}`) : 'Miscellineous';
        let sub = group.subEntries.get(subKey);
        if (!sub) {
          sub = { mbNo: officeNo, memberName: label, amount: 0 };
          group.subEntries.set(subKey, sub);
        }
        sub.amount += amt;
      }

      // offices in number order, Miscellineous last
      const orderedSubs = (g: Group) => Array.from(g.subEntries.values()).sort((a, b) => {
        if (!a.mbNo && b.mbNo) return 1;
        if (a.mbNo && !b.mbNo) return -1;
        return Number(a.mbNo) - Number(b.mbNo);
      });

      const toGroups = async (m: Map<string, Group>) => {
        const list = Array.from(m.values()).map(g => ({
          headCode: g.headCode,
          headName: g.headName,
          total: Math.round(g.total * 100) / 100,
          subEntries: orderedSubs(g).map(s => ({ ...s, amount: Math.round(s.amount * 100) / 100 })),
        }));
        return this.headOrder.sortByHeadOrder(list, (g: any) => g.headCode);
      };

      const receiptGroups = await toGroups(receiptMap);
      const paymentGroups = await toGroups(paymentMap);

      // As the legacy: the two totals are the sums of the listed legs, and Closing = Opening + Total Receipt - Total Payment
      const sum = (gs: Array<{ total: number }>) => Math.round(gs.reduce((s, g) => s + g.total, 0) * 100) / 100;
      const totalReceipts = sum(receiptGroups);
      const totalPayments = sum(paymentGroups);
      const totalCash = Math.round((openingBalance + totalReceipts) * 100) / 100;
      const closingBalance = Math.round((totalCash - totalPayments) * 100) / 100;

      return {
        date: dto.date,
        openingBalance,
        totalReceipts,
        totalPayments,
        totalCash,
        closingBalance,
        netBalance: Math.round((totalReceipts - totalPayments) * 100) / 100,
        // the real cash movement (Cash-In-Hand only), for the views that want it
        cashReceipts: totalCashReceipts,
        cashPayments: totalCashPayments,
        cashClosingBalance: Math.round((openingBalance + totalCashReceipts - totalCashPayments) * 100) / 100,
        receiptGroups,
        paymentGroups,
        totalHeads: receiptMap.size + paymentMap.size,
      };

    } catch (error) {
      this.logger.error('Error generating consolidation report:', error);
      throw new Error('Failed to generate consolidation report');
    }
  }

  private parseMoneyAmount(moneyValue: string): number {
    // PostgreSQL money type returns values like "$1,234.56" or "₹1,234.56" or "? 1,234.56"
    // Remove currency symbols, question marks, and commas, then parse as float
    if (!moneyValue) return 0;
    const cleanValue = moneyValue.toString().replace(/[$₹,?]/g, '').trim();
    return parseFloat(cleanValue) || 0;
  }
}