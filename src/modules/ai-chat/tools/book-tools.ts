import { Injectable, OnModuleInit } from '@nestjs/common';
import { CashBookService } from '../../cashbook/cashbook.service';
import { DayBookService } from '../../daybook/daybook.service';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

const money = (v: unknown): number => Math.round((Number(v) || 0) * 100) / 100;
const DATE = '^\\d{4}-\\d{2}-\\d{2}$';

/**
 * Kova AI wave-1 books tools (ES-1183). Both wrap existing GET report services with the same rights as their controllers.
 *  - cash_book -> CashBookService.getCashBookReport (receipts and payments by head for one day)
 *  - day_book  -> DayBookService.getDayBookGroupedReport (every ledger leg of one day, grouped by head)
 */
@Injectable()
export class KovaBookTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly cash: CashBookService,
    private readonly day: DayBookService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.cashBook());
    this.registry.register(this.dayBook());
  }

  cashBook(): KovaTool {
    return {
      name: 'cash_book',
      group: 'reports',
      description: 'The cash book of ONE day: opening balance, total receipts and payments by head, closing balance. Use only when the person says cash book.',
      parameters: { date: { type: 'string', description: 'the day as YYYY-MM-DD', pattern: DATE, fromUserText: true } },
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'CashBookService', method: 'getCashBookReport', http: 'GET' },
      run: async (args) => {
        if (!args.date) throw new KovaNeedsInput('date', 'For which day (YYYY-MM-DD) do you want the cash book?');
        const r: any = await this.cash.getCashBookReport({ date: String(args.date), outputType: 'screen' } as any);
        const entries: any[] = Array.isArray(r?.entries) ? r.entries : [];
        return {
          title: `Cash book of ${args.date}`,
          summary: `Opening ${money(r.openingBalance)}, receipts ${money(r.totalReceipts)}, payments ${money(r.totalPayments)}, closing ${money(r.closingBalance)}`,
          columns: [{ key: 'code', label: 'Code' }, { key: 'head', label: 'Head' }, { key: 'receipt', label: 'Receipt' }, { key: 'payment', label: 'Payment' }],
          rows: entries.map((e) => ({ code: e.code, head: e.headName, receipt: money(e.receipt), payment: money(e.payment) })),
        };
      },
    };
  }

  dayBook(): KovaTool {
    return {
      name: 'day_book',
      group: 'reports',
      description: 'The day book of ONE day: every single entry and transaction of that day (member, voucher, head, amount), listed by head. Use for "all entries", "all transactions" or "day book" of a date.',
      parameters: { date: { type: 'string', description: 'the day as YYYY-MM-DD', pattern: DATE, fromUserText: true } },
      required: [],
      requiredActions: ANY_WINDOW_RIGHT,
      readOnly: true,
      source: { service: 'DayBookService', method: 'getDayBookGroupedReport', http: 'GET' },
      run: async (args) => {
        if (!args.date) throw new KovaNeedsInput('date', 'For which day (YYYY-MM-DD) do you want the day book?');
        const r: any = await this.day.getDayBookGroupedReport({ date: String(args.date), outputType: 'screen', filterType: 'all' } as any);
        const rows: Array<Record<string, unknown>> = [];
        const add = (side: string, groups: any[]) => {
          for (const g of Array.isArray(groups) ? groups : []) {
            for (const e of g.entries ?? []) rows.push({ side, head: g.headName, member: e.mbNo, name: e.memberName, voucher: e.voucherNo, amount: money(e.amount), user: e.username });
          }
        };
        add('Receipt', r.receiptGroups);
        add('Payment', r.paymentGroups);
        return {
          title: `Day book of ${args.date}`,
          summary: `${r.totalTransactions ?? rows.length} entries; receipts ${money(r.totalReceipts)}, payments ${money(r.totalPayments)}, cash in ${money(r.cashReceipts)}, cash out ${money(r.cashPayments)}, closing ${money(r.closingBalance)}`,
          columns: [
            { key: 'side', label: 'Side' }, { key: 'head', label: 'Head' }, { key: 'member', label: 'Member' }, { key: 'name', label: 'Name' },
            { key: 'voucher', label: 'Voucher' }, { key: 'amount', label: 'Amount' }, { key: 'user', label: 'Entered by' },
          ],
          rows,
        };
      },
    };
  }
}
