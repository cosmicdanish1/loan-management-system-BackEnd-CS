import { Injectable, BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { assertTwoDecimals } from '../../shared/utils/money';
import { DataSource, QueryRunner } from 'typeorm';
import { AuditLogService } from '../../../common/logging/audit.service';
import { RdRulesService } from '../rd-rules.service';
import { resolvePostingDate } from '../../shared/utils/posting-date';

export interface RdMemberConfigHistoryRow {
    id: number;
    monthlyRdAmount: number;
    effectiveFromDate: string;
    setBy: string | null;
    createdAt: string;
}

/**
 * A member's chosen monthly RD amount, per financial year, kept as an
 * append-only history (mid-year changes are allowed per the user, so
 * "current amount" = the latest row by effective_from_date <= today for
 * that member+year — never an in-place update, so past periods stay exactly
 * as they were when the amount changes).
 */
@Injectable()
export class RdMemberConfigService {
    private readonly logger = new Logger(RdMemberConfigService.name);
    constructor(
        private readonly dataSource: DataSource,
        private readonly rdRules: RdRulesService,
    ) { }

    async setMonthlyAmount(
        mbno: string,
        yearcode: number,
        monthlyRdAmount: number,
        setBy: string,
        effectiveFromDate?: Date,
        externalQueryRunner?: QueryRunner,
    ): Promise<void> {
        // Runs on the caller's own transaction connection when given one —
        // needed so this can be called as part of a NEW member's creation
        // transaction (member-crud.service.ts), where the member row exists
        // only within that same uncommitted transaction and would be
        // invisible to a fresh connection via the plain DataSource.
        const runner: { query: (sql: string, params?: any[]) => Promise<any> } = externalQueryRunner ?? this.dataSource;

        // ES-353: NaN < minimum is false, so a text amount used to pass the minimum check and be stored as 'NaN';
        // an absurd figure (1e12) is refused as a typo
        if (!Number.isFinite(monthlyRdAmount) || monthlyRdAmount <= 0) {
            throw new BadRequestException('Monthly RD amount must be a number greater than zero.');
        }
        if (monthlyRdAmount > 9_999_999.99) {
            throw new BadRequestException('Monthly RD amount is too large.');
        }
        assertTwoDecimals(monthlyRdAmount, 'Monthly RD amount'); // ES-1163: 250.555 was stored as 250.5550

        const member = await runner.query(
            `SELECT mbno FROM member_master WHERE CAST(mbno AS text) = $1`,
            [mbno],
        );
        if (member.length === 0) {
            throw new NotFoundException(`Member ${mbno} not found`);
        }

        const minAmount = await this.rdRules.getRule('RULE_RD_MIN_MONTHLY_AMOUNT');
        if (monthlyRdAmount < minAmount) {
            throw new BadRequestException(
                `Monthly RD amount must be at least ₹${minAmount.toLocaleString('en-IN')}`,
            );
        }

        const yearRows = await runner.query(
            `SELECT yearcode FROM yearend WHERE yearcode = $1`,
            [yearcode],
        );
        if (yearRows.length === 0) {
            throw new BadRequestException(`Financial year ${yearcode} does not exist`);
        }

        // ES-615: no date given = effective from the Day-End working date (or today when Day End > Date settings says so)
        const workDate = (await resolvePostingDate(runner, 'RD_MEMBER_SETUP')).date;
        let effective: any = effectiveFromDate ?? null;
        if (effective === null) {
            // ES-783: both the first amount and later changes use the working date. The first amount counts from the start of
            // that month (nothing older to protect); a later change never starts before an amount already stored, so it always
            // wins for the months it covers.
            const latest = await runner.query(
                `SELECT to_char(MAX(effective_from_date), 'YYYY-MM-DD') AS d, count(*)::int AS n FROM rd_member_config WHERE mbno = $1 AND yearcode = $2`,
                [mbno, yearcode],
            );
            const n = Number(latest?.[0]?.n ?? 0);
            const last = String(latest?.[0]?.d ?? '');
            const wd = String(workDate).slice(0, 10);
            effective = n === 0 ? `${wd.slice(0, 7)}-01` : (last > wd ? last : wd);
        }
        const firstEver = (await runner.query(`SELECT 1 FROM rd_member_config WHERE mbno = $1 LIMIT 1`, [mbno])).length === 0;
        await runner.query(
            `INSERT INTO rd_member_config (mbno, yearcode, monthly_rd_amount, effective_from_date, set_by)
             VALUES ($1, $2, $3, $4::date, $5)`,
            [mbno, yearcode, monthlyRdAmount, effective, setBy],
        );
        this.logger.log(`Monthly RD amount for member ${mbno}, year ${yearcode}: ${monthlyRdAmount} from ${String(effective).slice(0, 10)} (set by ${setBy})`);
        // ES-1154: the first monthly amount of a member is the opening of the RD/CD account
        if (firstEver) AuditLogService.record('RD_OPENED', String(setBy || 'system'), `RD/CD account opened for member ${mbno}: ${monthlyRdAmount} a month from ${String(effective).slice(0, 10)}`);
    }

    /** True when the member already has any monthly amount for this financial year. */
    async hasAmount(mbno: string, yearcode: number): Promise<boolean> {
        const rows = await this.dataSource.query(
            `SELECT 1 FROM rd_member_config WHERE mbno = $1 AND yearcode = $2 LIMIT 1`,
            [mbno, yearcode],
        );
        return rows.length > 0;
    }

    /** The amount actually in effect for a member+year as of a given date
     *  (defaults to today) — the figure Demand Generation should use when
     *  building that month's rd_amount, and what the installment ledger's
     *  "expected_amount" should be populated from. */
    async getCurrentAmount(mbno: string, yearcode: number, asOfDate?: Date): Promise<number> {
        const asOf = asOfDate ?? new Date();
        const rows = await this.dataSource.query(
            `SELECT monthly_rd_amount FROM rd_member_config
             WHERE mbno = $1 AND yearcode = $2 AND effective_from_date <= $3
             ORDER BY effective_from_date DESC, id DESC LIMIT 1`,
            [mbno, yearcode, asOf],
        );
        return rows[0] ? Number(rows[0].monthly_rd_amount) : 0;
    }

    async getHistory(mbno: string, yearcode: number): Promise<RdMemberConfigHistoryRow[]> {
        const rows = await this.dataSource.query(
            `SELECT id, monthly_rd_amount, effective_from_date, set_by, created_at
             FROM rd_member_config
             WHERE mbno = $1 AND yearcode = $2
             ORDER BY effective_from_date ASC, id ASC`,
            [mbno, yearcode],
        );
        return rows.map((r: any) => ({
            id: r.id,
            monthlyRdAmount: Number(r.monthly_rd_amount),
            effectiveFromDate: r.effective_from_date,
            setBy: r.set_by,
            createdAt: r.created_at,
        }));
    }
}
