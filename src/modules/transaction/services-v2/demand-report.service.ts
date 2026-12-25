import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface DemandListFiltersDto {
    month: string;
    year: string;
    division?: string;
    branch?: string;
    sortBy?: 'Member No.' | 'Name' | 'Account No.';
}

@Injectable()
export class DemandReportService {
    private readonly logger = new Logger('DemandReportService');

    constructor(
        private readonly dataSource: DataSource,
    ) { }

    async getDemandList(filters: DemandListFiltersDto) {
        const monthMap: { [key: string]: number } = {
            'JAN': 1, 'FEB': 2, 'MAR': 3, 'APR': 4, 'MAY': 5, 'JUN': 6,
            'JUL': 7, 'AUG': 8, 'SEP': 9, 'OCT': 10, 'NOV': 11, 'DEC': 12
        };
        // ES-423: the month is read like the demand generator reads it (trimmed, any case), and the year must be
        // exactly four digits; parseInt used to turn "2026abc" into 2026 and answer for a year nobody asked for.
        const monthNum = monthMap[String(filters.month ?? '').trim().toUpperCase()] || 0;
        const yearText = String(filters.year ?? '').trim();
        if (!/^\d{4}$/.test(yearText)) {
            throw new BadRequestException(`year must be a 4-digit year, got '${filters.year ?? ''}'`);
        }
        const yearNum = Number(yearText);

        if (!monthNum) return [];

        const params: any[] = [monthNum, yearNum];
        const conditions = ['dm.demand_for_month = $1', 'dm.demand_for_year = $2'];
        if (filters.division) {
            params.push(filters.division);
            conditions.push(`mm.wingno::text = $${params.length}`);
        }
        if (filters.branch) {
            params.push(filters.branch);
            conditions.push(`dm.officeno::text = $${params.length}`);
        }

        // ES-972: the month before is read once for everybody, not once per member (28 s for the largest division).
        const prevAt = params.length + 1;
        params.push(monthNum === 1 ? 12 : monthNum - 1, monthNum === 1 ? yearNum - 1 : yearNum);

        const orderBy = filters.sortBy === 'Name'
            ? 'member_name ASC'
            : filters.sortBy === 'Account No.'
                ? 'dm.loancaseno ASC NULLS LAST'
                : 'dm.mbno ASC';
        const results = await this.dataSource.query(
            `SELECT dm.dmnd_srno as id, dm.mbno as "memberNo",
                    dm.demand_for_month as month, dm.demand_for_year as year,
                    dm.rln_installment_amount as "rlnInstallmentAmount",
                    dm.rln_interest as "rlnInterest",
                    dm.totaldemand as "totalDemand",
                    dm.balance_for_month as balance,
                    dm.officeno as "officeNo", dm.loancaseno as "loanCaseNo",
                    mm.pfno as "empNo", -- ES-972: Print Emp No option
                    COALESCE(prev.balance, 0) as "prevBalance", -- ES-972: Print Prev. Balance option (balance carried from the month before)
                    REGEXP_REPLACE(TRIM(COALESCE(mm.f_name,'') || ' ' || COALESCE(mm.m_name,'') || ' ' || COALESCE(mm.l_name,'')), '\\s+', ' ', 'g') as member_name,
                    CASE WHEN COALESCE(dm.balance_for_month,0) > 0 THEN 'Unpaid' ELSE 'Paid' END as status
             FROM demand_master dm
             LEFT JOIN member_master mm ON mm.mbno = dm.mbno
             LEFT JOIN (
                 SELECT p.mbno, SUM(COALESCE(p.balance_for_month, 0)) AS balance FROM demand_master p
                  WHERE p.demand_for_month = $${prevAt} AND p.demand_for_year = $${prevAt + 1}
                  GROUP BY p.mbno
             ) prev ON prev.mbno = dm.mbno
             WHERE ${conditions.join(' AND ')}
             ORDER BY ${orderBy}`,
            params,
        );

        return results.map((r: any) => ({
            ...r,
            memberName: r.member_name || `Member ${r.memberNo}`,
        }));
    }
}
