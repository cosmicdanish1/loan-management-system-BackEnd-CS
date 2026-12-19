import { Injectable, OnModuleInit } from '@nestjs/common';
import { SearchService } from '../../search/search.service';
import { MemberLedgerService } from '../../member-ledger/member-ledger.service';
import { KovaNeedsInput, KovaTool } from './kova-tool.types';
import { KovaToolRegistry } from './kova-tool-registry.service';

/**
 * First two Kova AI tools (ES-1181). Both wrap existing GET read services, with the same window rights as the screens.
 *  - member_search       -> the Find window (SearchService.globalSearch, type member)
 *  - member_detail_ledger -> Member Detail Ledger (MemberLedgerService.getMemberDetailLedgerReport)
 */
@Injectable()
export class KovaMemberTools implements OnModuleInit {
  constructor(
    private readonly registry: KovaToolRegistry,
    private readonly search: SearchService,
    private readonly ledger: MemberLedgerService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.memberSearch());
    this.registry.register(this.memberDetailLedger());
  }

  memberSearch(): KovaTool {
    return {
      name: 'member_search',
      group: 'members',
      description: 'Find members by name or member number and list them (member number, name, wing, division).',
      parameters: {
        query: {
          type: 'string',
          description: 'the name or member number to look for, exactly as the person typed it',
          minLength: 2,
          maxLength: 60,
          fromUserText: true,
        },
      },
      required: ['query'],
      requiredActions: ['FIND'],
      readOnly: true,
      source: { service: 'SearchService', method: 'globalSearch', http: 'GET' },
      run: async (args) => {
        const found = await this.search.globalSearch(String(args.query), 'member', 25);
        return {
          title: `Members matching "${args.query}"`,
          summary: `${found.length} member(s) found`,
          columns: [
            { key: 'memberNo', label: 'Member no' },
            { key: 'name', label: 'Name' },
            { key: 'wing', label: 'Wing' },
            { key: 'division', label: 'Division' },
          ],
          rows: found.map((r) => ({
            memberNo: r.memberNo ?? r.id,
            name: r.title,
            wing: r.wing ?? '',
            division: r.division ?? '',
          })),
        };
      },
    };
  }

  memberDetailLedger(): KovaTool {
    return {
      name: 'member_detail_ledger',
      group: 'statements',
      description:
        'Show the detail ledger (every head: shares, CD, loans, savings) of ONE member for a date range, as a table that can be downloaded.',
      parameters: {
        memberNumber: {
          type: 'string',
          description: 'the member number (digits only)',
          pattern: '^\\d{4,12}$',
          fromUserText: true,
        },
        fromDate: { type: 'string', description: 'start date as YYYY-MM-DD', pattern: '^\\d{4}-\\d{2}-\\d{2}$', fromUserText: true },
        toDate: { type: 'string', description: 'end date as YYYY-MM-DD', pattern: '^\\d{4}-\\d{2}-\\d{2}$', fromUserText: true },
      },
      required: ['memberNumber'],
      requiredActions: ['MEMBER_LEDGER_REPORT', 'MEMBER_LEDGER', 'MEMBER_DETAIL_LEDGER', 'DETAIL_LEDGER', 'MEMBER_LOAN_LEDGER'],
      readOnly: true,
      source: { service: 'MemberLedgerService', method: 'getMemberDetailLedgerReport', http: 'GET' },
      run: async (args) => {
        // the period is never guessed: the person is asked (the screen offers the financial years)
        if (!args.fromDate) throw new KovaNeedsInput('fromDate', 'From which date (YYYY-MM-DD) should the ledger start?');
        if (!args.toDate) throw new KovaNeedsInput('toDate', 'Up to which date (YYYY-MM-DD)?');
        if (String(args.fromDate) > String(args.toDate)) throw new KovaNeedsInput('fromDate', 'The start date is after the end date. Please give the period again.');

        const report = await this.ledger.getMemberDetailLedgerReport({
          memberNumber: String(args.memberNumber),
          fromDate: String(args.fromDate),
          toDate: String(args.toDate),
          outputType: 'screen',
        } as any);

        return {
          title: `Detail ledger of ${report.memberName || args.memberNumber} (${args.memberNumber}), ${args.fromDate} to ${args.toDate}`,
          summary: `${report.entries.length} entries, total debit ${report.totalDebits}, total credit ${report.totalCredits}`,
          columns: [
            { key: 'date', label: 'Date' },
            { key: 'accountHead', label: 'Head' },
            { key: 'voucherNo', label: 'Voucher' },
            { key: 'particulars', label: 'Particulars' },
            { key: 'debit', label: 'Debit' },
            { key: 'credit', label: 'Credit' },
            { key: 'balance', label: 'Balance' },
          ],
          rows: report.entries.map((e) => ({
            date: e.date,
            accountHead: e.accountHead,
            voucherNo: e.voucherNo,
            particulars: e.particulars,
            debit: e.debit,
            credit: e.credit,
            balance: e.balance ?? '',
          })),
        };
      },
    };
  }
}
