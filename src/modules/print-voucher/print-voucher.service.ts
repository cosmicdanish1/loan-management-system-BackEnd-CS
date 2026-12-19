import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactions } from './entities/transactions.entity';
import { HeadMaster } from './entities/head-master.entity';
import { MemberMaster } from '../member/entities/member-master.entity';
import { Ledger } from './entities/ledger.entity';
import { JournalVoucherDto, JournalEntryDto } from './dto/journal-voucher.dto';
import { VoucherPrintDto, VoucherPrintEntryDto } from './dto/print-voucher.dto';

export interface VoucherReference {
    voucher_no: string;
    voucher_date: string;
}

/**
 * ES-264: one collator for sorting voucher numbers (J00042 before J00100). `a.localeCompare(b, undefined, {numeric})`
 * builds a new collator on every call; with ~30,000 vouchers that made the journal lists take about 1.7 s just to
 * sort. Same order, about 13 times faster.
 */
const VOUCHER_NO_COLLATOR = new Intl.Collator(undefined, { numeric: true });

@Injectable()
export class PrintVoucherService {
    constructor(
        @InjectRepository(Transactions)
        private transactionsRepository: Repository<Transactions>,
        @InjectRepository(HeadMaster)
        private headMasterRepository: Repository<HeadMaster>,
        @InjectRepository(MemberMaster)
        private memberMasterRepository: Repository<MemberMaster>,
        @InjectRepository(Ledger)
        private ledgerRepository: Repository<Ledger>,
    ) { }

    private directionFor(type: string): 'Payment' | 'Receipt' {
        switch ((type || '').trim().toUpperCase()) {
            case 'P':
            case 'DR':
                return 'Payment';
            case 'R':
            case 'CR':
                return 'Receipt';
            default:
                throw new BadRequestException(`Unsupported voucher transaction type: ${type || '(empty)'}`);
        }
    }

    private amountFor(value: unknown): number {
        const amount = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[₹$,\s]/g, ''));
        if (!Number.isFinite(amount)) {
            throw new BadRequestException('Voucher contains an invalid transaction amount');
        }
        return amount;
    }

    private validateVoucherDate(voucherDate?: string): void {
        if (voucherDate && !/^\d{4}-\d{2}-\d{2}$/.test(voucherDate)) {
            throw new BadRequestException('Voucher date must use YYYY-MM-DD format');
        }
        // ES-1169: a day that does not exist (2026-02-31, 2026-13-45) is a 400 here, not a database error later
        const probe = voucherDate ? new Date(voucherDate.slice(0, 10) + 'T00:00:00Z') : null;
        if (probe && (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== voucherDate!.slice(0, 10))) {
            throw new BadRequestException('Voucher date must be a real date like 2026-04-01');
        }
    }

    private voucherDateString(value: Date | string): string {
        return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
    }

    async getVoucherByNo(voucherNo: string, voucherDate?: string): Promise<VoucherPrintDto> {
        this.validateVoucherDate(voucherDate);
        const query = this.transactionsRepository.createQueryBuilder('transaction')
            .where('transaction.receipt_vchr_no = :voucherNo', { voucherNo })
            .andWhere("COALESCE(transaction.vchr_type, '') NOT IN ('JV', 'J')");
        if (voucherDate) {
            query.andWhere("transaction.trans_date >= CAST(:voucherDate AS date) AND transaction.trans_date < CAST(:voucherDate AS date) + INTERVAL '1 day'", { voucherDate });
        }
        const allTransactions = await query.orderBy('transaction.trans_no', 'ASC').getMany();

        // ES-905: an unposted (PENDING) voucher is not a legal document yet; only posted vouchers print.
        if (allTransactions.length > 0 && allTransactions.every(trans => String((trans as any).pass_flag || '').trim().toUpperCase() === 'N')) {
            throw new BadRequestException(`Voucher ${voucherNo} is not posted yet (pending), so it cannot be printed`);
        }
        const transactions = await this.dropCounterLeg(allTransactions);

        if (transactions.length === 0) {
            // ES-708: vouchers of the legacy migration (74,000+) live in the ledger only; transactions holds just the
            // vouchers this app saved. Read the Receipt / Payment voucher from the ledger when it is not in transactions.
            const fromLedger = await this.getLedgerVoucher(voucherNo, voucherDate);
            if (fromLedger) return fromLedger;
            throw new NotFoundException(`Voucher ${voucherNo} not found`);
        }

        const firstTrans = transactions[0];
        const directions = new Set(transactions.map(trans => this.directionFor(trans.trans_type)));
        const dto = new VoucherPrintDto();
        dto.voucher_no = voucherNo;
        dto.trans_date = firstTrans.trans_date;
        dto.narration = firstTrans.narration;
        dto.dr_cr = directions.size === 1 ? [...directions][0] : 'Mixed';
        const modes: Record<string, string> = { C: 'Cash', Q: 'Cheque', B: 'Bank Transfer' };
        dto.mode = modes[(firstTrans.modeofpay || '').trim().toUpperCase()] || 'Other';
        dto.cheque_no = firstTrans.cheq_no;
        dto.cheque_date = firstTrans.cheq_date;
        dto.bank_name = firstTrans.bankname;

        if (firstTrans.mbno && Number(firstTrans.mbno) !== 0) {
            const member = await this.memberMasterRepository.findOne({
                where: { mbno: firstTrans.mbno.toString() },
            });
            dto.member_no = firstTrans.mbno;
            dto.member_name = member ? member.fullName : 'Unknown Member';
        }

        dto.entries = [];
        let total = 0;
        for (const trans of transactions) {
            const entryDto = new VoucherPrintEntryDto();
            entryDto.trans_no = trans.trans_no;
            entryDto.head_code = trans.code;
            entryDto.amount = this.amountFor(trans.trans_amt);
            entryDto.direction = this.directionFor(trans.trans_type);
            entryDto.narration = trans.narration;
            entryDto.mbno = trans.mbno && Number(trans.mbno) !== 0 ? trans.mbno : undefined;
            if (trans.mbno && Number(trans.mbno) !== 0) {
                const member = await this.memberMasterRepository.findOne({ where: { mbno: trans.mbno.toString() } });
                entryDto.member_name = member?.fullName || 'Unknown Member';
            } else {
                entryDto.member_name = '';
            }

            const head = await this.headMasterRepository.findOne({ where: { code: trans.code } });
            entryDto.head_name = head ? head.head_name : 'Unknown Head';
            dto.entries.push(entryDto);
            total += entryDto.amount;
        }
        // ES-905: the total is the voucher total of the printed lines; when payment and deduction lines are mixed (loan payment)
        // it is the net the member receives.
        const paid = dto.entries.filter(e => e.direction === 'Payment').reduce((n, e) => n + e.amount, 0);
        const received = dto.entries.filter(e => e.direction === 'Receipt').reduce((n, e) => n + e.amount, 0);
        dto.total_amount = Math.round((paid > 0 && received > 0 ? Math.abs(paid - received) : paid + received) * 100) / 100;
        return dto;
    }

    /**
     * ES-905: voucher.service.createVoucher adds the balancing cash / bank leg to the transactions of a Receipt or Payment
     * voucher. The printed voucher shows the lines only (as getLedgerVoucher does), so that opposite-direction leg is removed.
     */
    private async dropCounterLeg(transactions: any[]): Promise<any[]> {
        if (transactions.length < 2) return transactions;
        const cashLike = new Set<string>();
        for (const code of new Set<string>(transactions.map(t => t.code))) {
            const head: any = await this.headMasterRepository.findOne({ where: { code } });
            if (['CINH', 'BANK'].includes(String(head?.headtype ?? '').trim())) cashLike.add(code);
        }
        const lines = transactions.filter(t => !cashLike.has(t.code));
        if (lines.length === 0) return transactions;
        const lineDirections = new Set(lines.map(t => this.directionFor(t.trans_type)));
        if (lineDirections.size !== 1) return transactions; // payment with deductions: nothing to drop
        const lineSide = [...lineDirections][0];
        const kept = transactions.filter(t => !(cashLike.has(t.code) && this.directionFor(t.trans_type) !== lineSide));
        return kept.length > 0 ? kept : transactions;
    }

    async getAllVoucherNos(): Promise<string[]> {
        const transactions = await this.transactionsRepository
            .createQueryBuilder('transaction')
            .select('DISTINCT transaction.receipt_vchr_no', 'voucher_no')
            .where("transaction.receipt_vchr_no != ''")
            .andWhere("COALESCE(transaction.vchr_type, '') NOT IN ('JV', 'J')")
            .orderBy('voucher_no', 'DESC')
            .getRawMany();

        return transactions.map(transaction => transaction.voucher_no);
    }

    /**
     * The two voucher lists read the whole ledger (every voucher ever posted, ~30-44k rows). When several callers ask
     * while one run is still going (two windows opening, a test loop) they share that run instead of each scanning the
     * ledger; once it finishes the next call starts a fresh one, so a voucher posted a second ago is always in the list.
     */
    private readonly listRuns = new Map<string, Promise<VoucherReference[]>>();

    private shareListRun(key: string, build: () => Promise<VoucherReference[]>): Promise<VoucherReference[]> {
        let run = this.listRuns.get(key);
        if (!run) {
            run = build().finally(() => this.listRuns.delete(key));
            this.listRuns.set(key, run);
        }
        return run;
    }

    /**
     * Optional date (YYYY-MM-DD): list only that day's vouchers. The windows open on one date, so they ask for just that
     * day (a few dozen rows) instead of every voucher ever posted. Without a date the full list is returned as before.
     */
    getAllVoucherReferences(date?: string): Promise<VoucherReference[]> {
        this.validateVoucherDate(date);
        return this.shareListRun(`receipt-payment|${date ?? ''}`, () => this.buildVoucherReferences(date));
    }

    getAllJournalVoucherReferences(date?: string): Promise<VoucherReference[]> {
        this.validateVoucherDate(date);
        return this.shareListRun(`journal|${date ?? ''}`, () => this.buildJournalVoucherReferences(date));
    }

    // A one-day filter on trans_date, or nothing when no date is given. The date is always a bound parameter.
    private dayFilter(date: string | undefined, column = 'trans_date'): { sql: string; params: string[] } {
        return date
            ? { sql: ` AND ${column} >= CAST($1 AS date) AND ${column} < CAST($1 AS date) + INTERVAL '1 day'`, params: [date] }
            : { sql: '', params: [] };
    }

    private async buildVoucherReferences(date?: string): Promise<VoucherReference[]> {
        // ES-708: the date comes back as TEXT (to_char). It used to be a JS Date made from a local midnight and cut with
        // toISOString(), which is the day before on an IST server, so the list said 22-Nov while the voucher is dated
        // 23-Nov and the lookup with that date answered "Voucher not found".
        const day = this.dayFilter(date);
        const [transactionRows, ledgerRows] = await Promise.all([
            this.transactionsRepository.query(
                `SELECT receipt_vchr_no AS voucher_no, to_char(CAST(trans_date AS date), 'YYYY-MM-DD') AS voucher_date
                   FROM transactions
                  WHERE receipt_vchr_no != '' AND COALESCE(vchr_type, '') NOT IN ('JV', 'J')${day.sql}
                  GROUP BY receipt_vchr_no, CAST(trans_date AS date)`, day.params,
            ),
            this.ledgerRepository.query(
                `SELECT receipt_vchr_no AS voucher_no, to_char(CAST(trans_date AS date), 'YYYY-MM-DD') AS voucher_date
                   FROM ledger
                  WHERE receipt_vchr_no != '' AND vchr_type IN ('P', 'R')${day.sql}
                  GROUP BY receipt_vchr_no, CAST(trans_date AS date)`, day.params,
            ),
        ]);
        const byKey = new Map<string, VoucherReference>();
        for (const row of [...ledgerRows, ...transactionRows]) {
            const ref = { voucher_no: row.voucher_no, voucher_date: this.voucherDateString(row.voucher_date) };
            byKey.set(`${ref.voucher_no}|${ref.voucher_date}`, ref);
        }
        return [...byKey.values()].sort((left, right) =>
            right.voucher_date.localeCompare(left.voucher_date) || VOUCHER_NO_COLLATOR.compare(right.voucher_no, left.voucher_no));
    }

    /**
     * A Receipt / Payment voucher of the legacy migration, rebuilt from the ledger. The ledger holds both sides of the
     * voucher: the lines (heads and members) and the counter leg on Cash-In-Hand or a bank head (credit side of a Payment
     * voucher, debit side of a Receipt voucher). The legacy window shows the lines only, so the counter leg is left out.
     */
    private async getLedgerVoucher(voucherNo: string, voucherDate?: string): Promise<VoucherPrintDto | null> {
        const params: any[] = [voucherNo];
        let dateFilter = '';
        if (voucherDate) {
            params.push(voucherDate);
            dateFilter = "AND l.trans_date >= CAST($2 AS date) AND l.trans_date < CAST($2 AS date) + INTERVAL '1 day'";
        }
        const rows: any[] = await this.ledgerRepository.query(
            `SELECT l.ledgerid, l.trans_no, to_char(l.trans_date, 'YYYY-MM-DD') AS voucher_date, l.trans_date, l.trans_type, l.vchr_type,
                    l.code, l.mbno, l.trans_amt, l.narration, l.modeofpay, l.cust_bank_name,
                    COALESCE(h.head_name, l.code) AS head_name, COALESCE(h.headtype, '') AS headtype
               FROM ledger l
               LEFT JOIN headmaster h ON h.code = l.code
              WHERE l.receipt_vchr_no = $1 AND l.vchr_type IN ('P', 'R') ${dateFilter}
              ORDER BY l.ledgerid`,
            params,
        );
        if (rows.length === 0) return null;

        const isPayment = String(rows[0].vchr_type).trim().toUpperCase() === 'P';
        const counterSide = isPayment ? 'Receipt' : 'Payment'; // the counter leg is the opposite side of the lines
        const lines = rows.filter(r => !(['CINH', 'BANK'].includes(String(r.headtype)) && this.directionFor(r.trans_type) === counterSide));
        const used = lines.length > 0 ? lines : rows;

        const dto = new VoucherPrintDto();
        dto.voucher_no = voucherNo;
        dto.trans_date = rows[0].trans_date;
        dto.narration = String(rows.find(r => r.narration)?.narration ?? '');
        const directions = new Set(used.map(r => this.directionFor(r.trans_type)));
        dto.dr_cr = directions.size === 1 ? [...directions][0] : 'Mixed';
        const modes: Record<string, string> = { C: 'Cash', Q: 'Cheque', B: 'Bank Transfer' };
        dto.mode = modes[String(used[0].modeofpay ?? '').trim().toUpperCase()] || 'Other';
        dto.bank_name = used[0].cust_bank_name || undefined;

        const firstMember = used.find(r => r.mbno && Number(r.mbno) !== 0);
        if (firstMember) {
            const member = await this.memberMasterRepository.findOne({ where: { mbno: String(firstMember.mbno) } });
            dto.member_no = firstMember.mbno;
            dto.member_name = member ? member.fullName : 'Unknown Member';
        }

        dto.entries = [];
        let total = 0;
        for (const r of used) {
            const entry = new VoucherPrintEntryDto();
            entry.trans_no = Number(r.ledgerid);
            entry.head_code = r.code;
            entry.head_name = r.head_name;
            entry.amount = this.amountFor(r.trans_amt);
            entry.direction = this.directionFor(r.trans_type);
            entry.narration = r.narration ?? '';
            if (r.mbno && Number(r.mbno) !== 0) {
                entry.mbno = r.mbno;
                const member = await this.memberMasterRepository.findOne({ where: { mbno: String(r.mbno) } });
                entry.member_name = member?.fullName || 'Unknown Member';
            } else {
                entry.member_name = '';
            }
            dto.entries.push(entry);
            total += entry.amount;
        }
        dto.total_amount = Math.round(total * 100) / 100;
        return dto;
    }

    async getAllJournalVoucherNos(): Promise<string[]> {
        const [transactionVouchers, legacyVouchers] = await Promise.all([this.transactionsRepository
            .createQueryBuilder('transaction')
            .select('DISTINCT transaction.receipt_vchr_no', 'voucher_no')
            .where("transaction.receipt_vchr_no != ''")
            .andWhere("transaction.vchr_type IN ('JV', 'J')")
            .orderBy('voucher_no', 'DESC')
            .getRawMany(), this.ledgerRepository
            .createQueryBuilder('ledger')
            .select('DISTINCT ledger.receipt_vchr_no', 'voucher_no')
            .where("ledger.receipt_vchr_no != ''")
            .andWhere("ledger.vchr_type IN ('JV', 'J')")
            .orderBy('voucher_no', 'DESC')
            .getRawMany()]);

        return [...new Set([...transactionVouchers, ...legacyVouchers].map(voucher => voucher.voucher_no))]
            .sort((left, right) => VOUCHER_NO_COLLATOR.compare(right, left));
    }

    private async buildJournalVoucherReferences(date?: string): Promise<VoucherReference[]> {
        // ES-264: plain queries that return the date as text. The query builder turned each of the ~30,000 rows into a
        // JS Date and back, which took about 3 s of the 3.7 s this list needed; same rows, same dates.
        const day = this.dayFilter(date);
        const [transactionRows, ledgerRows] = await Promise.all([
            this.transactionsRepository.query(
                `SELECT receipt_vchr_no AS voucher_no, to_char(CAST(trans_date AS date), 'YYYY-MM-DD') AS voucher_date
                   FROM transactions
                  WHERE receipt_vchr_no != '' AND vchr_type IN ('JV', 'J')${day.sql}
                  GROUP BY receipt_vchr_no, CAST(trans_date AS date)`, day.params,
            ),
            this.ledgerRepository.query(
                `SELECT receipt_vchr_no AS voucher_no, to_char(CAST(trans_date AS date), 'YYYY-MM-DD') AS voucher_date
                   FROM ledger
                  WHERE receipt_vchr_no != '' AND vchr_type IN ('JV', 'J')${day.sql}
                  GROUP BY receipt_vchr_no, CAST(trans_date AS date)`, day.params,
            ),
        ]);
        const byKey = new Map<string, VoucherReference>();
        for (const row of [...transactionRows, ...ledgerRows]) {
            const ref = { voucher_no: row.voucher_no, voucher_date: this.voucherDateString(row.voucher_date) };
            byKey.set(`${ref.voucher_no}|${ref.voucher_date}`, ref);
        }
        return [...byKey.values()].sort((left, right) =>
            right.voucher_date.localeCompare(left.voucher_date) || VOUCHER_NO_COLLATOR.compare(right.voucher_no, left.voucher_no));
    }

    async getJournalVoucherByNo(voucherNo: string, voucherDate?: string): Promise<JournalVoucherDto> {
        this.validateVoucherDate(voucherDate);
        // Journal posting persists every voucher leg to transactions; ledger only
        // receives member-linked legs, which would silently omit general-account rows.
        const transactionQuery = this.transactionsRepository.createQueryBuilder('transaction')
            .where('transaction.receipt_vchr_no = :voucherNo', { voucherNo })
            .andWhere("transaction.vchr_type IN ('JV', 'J')");
        if (voucherDate) {
            transactionQuery.andWhere("transaction.trans_date >= CAST(:voucherDate AS date) AND transaction.trans_date < CAST(:voucherDate AS date) + INTERVAL '1 day'", { voucherDate });
        }
        let entries = await transactionQuery.orderBy('transaction.trans_no', 'ASC').getMany();
        if (entries.length === 0) {
            const legacyQuery = this.ledgerRepository.createQueryBuilder('ledger')
                .where('ledger.receipt_vchr_no = :voucherNo', { voucherNo })
                .andWhere("ledger.vchr_type IN ('JV', 'J')");
            if (voucherDate) {
                legacyQuery.andWhere("ledger.trans_date >= CAST(:voucherDate AS date) AND ledger.trans_date < CAST(:voucherDate AS date) + INTERVAL '1 day'", { voucherDate });
            }
            const legacyEntries = await legacyQuery.orderBy('ledger.trans_no', 'ASC').getMany();
            entries = legacyEntries as unknown as Transactions[];
        }

        if (entries.length === 0) {
            throw new NotFoundException(`Journal Voucher ${voucherNo} not found`);
        }

        const dto = new JournalVoucherDto();
        dto.voucher_no = voucherNo;
        dto.trans_date = entries[0].trans_date;
        dto.narration = entries[0].narration;
        dto.entries = [];

        for (const entry of entries) {
            const entryDto = new JournalEntryDto();
            entryDto.trans_no = entry.trans_no;
            entryDto.member_code = entry.mbno && Number(entry.mbno) !== 0 ? entry.mbno : '';
            entryDto.head_code = entry.code;
            const amount = this.amountFor(entry.trans_amt);
            const direction = this.directionFor(entry.trans_type);
            entryDto.debit = direction === 'Payment' ? amount : 0;
            entryDto.credit = direction === 'Receipt' ? amount : 0;

            const member = entry.mbno && Number(entry.mbno) !== 0
                ? await this.memberMasterRepository.findOne({ where: { mbno: entry.mbno.toString() } })
                : null;
            entryDto.member_name = member ? member.fullName : '';

            const head = await this.headMasterRepository.findOne({ where: { code: entry.code } });
            entryDto.head_name = head ? head.head_name : `Head ${entry.code}`;
            dto.entries.push(entryDto);
        }

        return dto;
    }
}
