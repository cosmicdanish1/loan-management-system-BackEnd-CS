import { BadRequestException, ConflictException, HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { DemandMaster } from '../entities/demand-master.entity';

// Interfaces for input/output
export interface DemandGenerationDto {
    month: string;
    year: string;
    divisionRO: string;
    from?: string;
    to?: string;
    /** Optional exact member scope used by controlled test runs and admin tools. */
    memberNos?: string[];
}

import { AuditLogService } from '../../../common/logging/audit.service';
/** ES-1070: an instalment above this is a data error, not a demand (same maximum the demand import accepts). */
const MAX_GENERATED_EMI = 10000000;

@Injectable()
export class DemandGenerationService {
    private readonly logger = new Logger(DemandGenerationService.name);

    constructor(
        @InjectRepository(DemandMaster)
        private readonly demandRepository: Repository<DemandMaster>,
        private readonly dataSource: DataSource,
    ) { }

    async generateDemand(dto: DemandGenerationDto) {
        this.logger.log(`Starting demand generation for ${dto.month} ${dto.year}`);

        const monthMap: { [key: string]: number } = {
            'JAN': 1, 'FEB': 2, 'MAR': 3, 'APR': 4, 'MAY': 5, 'JUN': 6,
            'JUL': 7, 'AUG': 8, 'SEP': 9, 'OCT': 10, 'NOV': 11, 'DEC': 12
        };
        const monthNum = monthMap[String(dto.month || '').trim().toUpperCase()] || 0;
        const yearNum = /^\d{4}$/.test(String(dto.year ?? '').trim()) ? parseInt(String(dto.year).trim(), 10) : 0;

        // Bad input is a client error, not a server fault, and only a realistic year is accepted. (ES-354)
        if (!monthNum) {
            throw new BadRequestException(`Invalid month '${dto.month}'. Use JAN to DEC.`);
        }
        const thisYear = new Date().getFullYear();
        if (!yearNum || yearNum < thisYear - 5 || yearNum > thisYear + 10) {
            throw new BadRequestException(`Invalid year '${dto.year}'. Use a 4-digit year between ${thisYear - 5} and ${thisYear + 10}.`);
        }

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // BUG FIX 1: The count check was done OUTSIDE the transaction using `this.demandRepository.count`,
            // then the queryRunner was released with an open transaction on early return.
            // Fix: move the duplicate check INSIDE the queryRunner transaction and use FOR UPDATE
            // to prevent two concurrent requests both seeing count=0 and both inserting.
            await queryRunner.query('LOCK TABLE demand_master IN SHARE ROW EXCLUSIVE MODE');
            const countResult = await queryRunner.query(
                `SELECT COUNT(*) as cnt FROM demand_master WHERE demand_for_month = $1 AND demand_for_year = $2`,
                [monthNum, yearNum]
            );
            // ES-759: the duplicate check is per member. A run for a few members (memberNos) must not block the full run
            // of the month, and a run that finds every member already done is a 409, not a silent "success".
            const existingRows = await queryRunner.query(
                `SELECT DISTINCT CAST(mbno AS text) AS mbno FROM demand_master WHERE demand_for_month = $1 AND demand_for_year = $2`,
                [monthNum, yearNum]
            );
            const alreadyHave = new Set<string>(existingRows.map((r: any) => String(r.mbno)));

            // Fetch Active Members
            const members = await queryRunner.query(
                `SELECT mbno, officeno FROM member_master
                 WHERE COALESCE(isactive, 'Y') <> 'N'
                 AND ($1 = '' OR officeno::text = $1)
                 AND ($2::text[] IS NULL OR CAST(mbno AS text) = ANY($2::text[]))`,
                [dto.divisionRO || '',
                    Array.isArray(dto.memberNos) && dto.memberNos.length > 0
                        ? dto.memberNos.map(String)
                        : null]
            );

            this.logger.log(`Generating demand for ${members.length} active members...`);

            const demands: any[] = [];
            let alreadyDone = 0;

            // Fetch All Active Loans efficiently
            // ES-1070: the instalment goes to the column of the loan's own type (it used to be all regular-loan principal, so
            // an emergency/other-loan instalment was posted to the regular-loan head). A loan with an instalment that is not
            // a sensible amount (zero, negative, or above the import maximum) is left out and reported, never generated.
            const activeLoans = await queryRunner.query(`
                SELECT mbno,
                       CASE UPPER(COALESCE(loantype,'')) WHEN 'ELN' THEN 'eln' WHEN 'ALN' THEN 'aln' WHEN 'MLN' THEN 'mln' ELSE 'rln' END AS kind,
                       -- ES-1115: a loan is never asked for more than it still owes, and its interest is demanded with it
                       SUM(LEAST(instal_amt, balance)) AS total_emi,
                       SUM(CASE WHEN COALESCE(intt_amount, 0) > 0 THEN intt_amount ELSE 0 END) AS total_intt
                FROM loan_master
                WHERE balance > 0 AND instal_amt > 0 AND instal_amt <= ${MAX_GENERATED_EMI}
                GROUP BY mbno, 2
            `);
            const refusedLoans = await queryRunner.query(`
                SELECT loancaseno, mbno, instal_amt FROM loan_master
                WHERE balance > 0 AND (instal_amt > ${MAX_GENERATED_EMI})
            `);
            // pg can return numeric member IDs as strings while a grouped
            // query may return the same IDs as numbers. Normalize both sides
            // so every selected member receives its calculated demand.
            const loanMap = new Map<string, { rln: number; eln: number; aln: number; mln: number; total: number; intt: Record<string, number> }>();
            for (const l of activeLoans) {
                const key = String(l.mbno);
                const cur = loanMap.get(key) ?? { rln: 0, eln: 0, aln: 0, mln: 0, total: 0, intt: { rln: 0, eln: 0, aln: 0, mln: 0 } };
                const amt = Math.round((parseFloat(l.total_emi) || 0) * 100) / 100;
                const intt = amt > 0 ? Math.round((parseFloat(l.total_intt) || 0) * 100) / 100 : 0;
                const kind = (l.kind || 'rln') as 'rln' | 'eln' | 'aln' | 'mln';
                cur[kind] += amt;
                cur.intt[kind] += intt;
                cur.total = Math.round((cur.total + amt + intt) * 100) / 100;
                loanMap.set(key, cur);
            }

            for (const member of members) {
                const mbno = String(member.mbno);
                if (alreadyHave.has(mbno)) { alreadyDone++; continue; }
                const emi = loanMap.get(mbno);
                const totalDemand = emi?.total ?? 0; // Add more heads (RD, shares, insurance) as needed

                if (totalDemand > 0) {
                    demands.push({
                        month: monthNum,
                        year: yearNum,
                        memberNo: mbno,
                        officeNo: member.officeno,
                        balance: totalDemand,
                        totalDemand: totalDemand,
                        rln: emi!.rln, eln: emi!.eln, aln: emi!.aln, mln: emi!.mln,
                        rlnIntt: emi!.intt.rln, elnIntt: emi!.intt.eln, alnIntt: emi!.intt.aln, mlnIntt: emi!.intt.mln,
                    });
                }
            }

            // BUG FIX 3: Original code built SQL via string interpolation:
            //   `VALUES ${chunk.map(d => `(${d.month}, ${d.year}, ${d.memberNo}, ...)`).join(',')}`
            // This is a SQL injection risk and will crash with a SQL syntax error if any value is
            // null, undefined, or NaN (e.g. if totalDemand is NaN → "VALUES (..., NaN, ...)" is invalid SQL).
            // Fix: use individual parameterized INSERTs per record, which is safe and correct.
            if (demands.length > 0) {
                const serialResult = await queryRunner.query(
                    'SELECT COALESCE(MAX(dmnd_srno), 0) + 1 AS next_serial FROM demand_master',
                );
                let nextSerial = Number(serialResult[0]?.next_serial || 1);
                for (const d of demands) {
                    await queryRunner.query(
                        `INSERT INTO demand_master (
                           demand_for_month, demand_for_year, mbno, officeno, dmnd_srno,
                           demand_posted, sd, passflag, receipt_vchr_no,
                           rln_installment_amount, eln_installment_amount, aln_installment_amount, mln_installment_amount,
                           rln_interest, eln_interest, aln_interest, mln_interest,
                           totaldemand, balance_for_month
                         ) VALUES ($1,$2,$3,$4,$5,'N','N','N','',$6,$7,$8,$9,$11,$12,$13,$14,$10,$10)`,
                        [d.month, d.year, d.memberNo, d.officeNo, nextSerial++, d.rln, d.eln, d.aln, d.mln, d.totalDemand, d.rlnIntt, d.elnIntt, d.alnIntt, d.mlnIntt]
                    );
                }
            }

            if (demands.length === 0 && alreadyDone > 0) {
                await queryRunner.rollbackTransaction();
                throw new ConflictException(`Demand for ${dto.month} ${dto.year} already exists for all ${alreadyDone} selected member(s). Nothing was generated.`);
            }

            await queryRunner.commitTransaction();
            AuditLogService.record('DEMAND_GENERATED', 'system', `Demand generated for ${dto.month} ${dto.year}: ${demands.length} member(s)`);

            return {
                success: true,
                generated: demands.length,
                alreadyExisted: alreadyDone,
                refusedLoans: refusedLoans.map((l: any) => ({ loancaseno: String(l.loancaseno), mbno: String(l.mbno), instalment: Number(l.instal_amt) })),
                message: `Successfully generated demand for ${demands.length} members for ${dto.month} ${dto.year}.`
                    + (refusedLoans.length > 0 ? ` ${refusedLoans.length} loan(s) with an instalment above ${MAX_GENERATED_EMI.toLocaleString('en-IN')} were left out; check them (case numbers: ${refusedLoans.slice(0, 10).map((l: any) => l.loancaseno).join(', ')}).` : '')
                    + (alreadyDone > 0 ? ` ${alreadyDone} member(s) already had it and were left as they are.` : ''),
            };

        } catch (error: any) {
            if (error instanceof HttpException) { if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction(); throw error; }
            await queryRunner.rollbackTransaction();
            this.logger.error('Demand generation failed', error);
            throw new Error('Failed to generate demand: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }
}
