import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { logCaught } from '../../../common/logging/log-caught';
import { MemberLookupResponseDto } from '../dto/member-lookup.dto';

/**
 * Member Lookup Service - Handles member search and lookup operations.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from member.service.ts for single responsibility
 */
@Injectable()
export class MemberLookupService {
    private readonly logger = new Logger('MemberLookupService');

    constructor(private readonly dataSource: DataSource) { }

    /**
     * Lookup members for loan application and other forms
     */
    async lookupMembers(search?: string, limit?: number, offset?: number, has?: string, includeInactive?: boolean | string): Promise<MemberLookupResponseDto[]> {
        try {
            this.logger.log(`Looking up members: search ${search ? "given" : "none"}, limit ${limit}, offset ${offset ?? 0}`);

            // Set defaults and limits
            // A missing, non numeric, zero or negative limit falls back to the default; never LIMIT -5 or LIMIT 'abc' in SQL
            const wantedLimit = Number(limit);
            const actualLimit = Number.isFinite(wantedLimit) && wantedLimit >= 1 ? Math.min(Math.floor(wantedLimit), 1000) : 500; // default 500, max 1000
            const wantedOffset = Number(offset);
            const actualOffset = Number.isFinite(wantedOffset) && wantedOffset >= 0 ? Math.floor(wantedOffset) : 0;

            // BUG FIX 8: Was interpolating `search` directly into SQL → SQL injection.
            // Now uses parameterized placeholders; search pattern built in JS then passed as a safe param.
            const params: any[] = [actualLimit, actualOffset];
            let searchClause = '';
            // ES-622: repeated spaces are collapsed (the name is matched with its spaces collapsed too), and % _  typed by
            // the user are escaped so they mean themselves and are not LIKE wildcards that match everybody.
            const term = String(search ?? '').replace(/\s+/g, ' ').trim();
            if (term) {
                params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
                searchClause = `AND (REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') ILIKE $3 OR m.mbno::text ILIKE $3)`;
            }

            // Optional "only members that hold X" filter (the RD/CD Statement lists members with a compulsory deposit): a fixed
            // whitelist, never a value from the caller put into the SQL.
            let hasClause = '';
            if (String(has ?? '').trim().toLowerCase() === 'cd') {
                hasClause = `AND (EXISTS (SELECT 1 FROM ledger lg WHERE lg.mbno = m.mbno AND lg.code = 'L1004')
                  OR EXISTS (SELECT 1 FROM fundsmaster fm WHERE fm.mbno = m.mbno AND COALESCE(fm.cdopbal, 0) <> 0))`;
            }

            // ES-884: Member Master must be able to open every member, including inactive ones (to correct details or
            // reactivate through Member Status); every other window keeps the active-only list.
            const includeAll = includeInactive === true || String(includeInactive ?? '').toLowerCase() === 'true';
            const query = `
        SELECT DISTINCT
          m.mbno as memberNo,
          REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as memberName,
          m.officeno as officeNo,
          m.wingno as wingNo,
          COALESCE(d.name, 'Unknown Office') as officeName
        FROM member_master m
        LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
        WHERE ${includeAll ? 'TRUE' : "(m.isactive = 'Y' OR m.isactive = '1')"} AND m.mbno IS NOT NULL
        ${searchClause}
        ${hasClause}
        ORDER BY REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g')
        LIMIT $1 OFFSET $2
      `;

            this.logger.log(`Executing member query, limit ${actualLimit}, offset ${actualOffset}`);
            const result = await this.dataSource.query(query, params);
            this.logger.log(`Member query result count: ${result.length}`);

            const mappedResult = result.map((member: any) => ({
                memberNo: member.memberno,
                memberName: member.membername,
                officeNo: member.officeno,
                wingNo: member.wingno,
                officeName: member.officename
            }));

            this.logger.log(`Member mapped result count: ${mappedResult.length}`);
            return mappedResult;
        } catch (error) {
            logCaught(this.logger, `Error in lookupMembers`, error);
            // Do not hide a database failure as "no members found": the caller must see that the lookup failed (ES-402)
            throw error;
        }
    }

    /**
     * Quick Search (ES-741): find loan cases, savings and recurring-deposit accounts by their number.
     * Read-only. Digits only; fixed-deposit accounts are left out on purpose (Fixed Deposit is on hold).
     * A loan case is matched by number prefix, a member number matches only exactly.
     */
    async quickAccounts(q: string): Promise<Array<{ kind: 'loan' | 'sb' | 'rd'; accountNo: string; memberNo: string; memberName: string; balance: number; status: string; extra: string }>> {
        const digits = String(q ?? '').replace(/\D/g, '').slice(0, 18);
        if (digits.length < 3) return [];
        const name = `REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g')`;
        const prefix = `${digits}%`;

        const [loans, sbs, rds] = await Promise.all([
            this.dataSource.query(
                `SELECT l.loancaseno::text AS no, l.mbno::text AS mbno, ${name} AS name, COALESCE(l.balance, 0) AS balance,
                        COALESCE(NULLIF(TRIM(l.loantype::text), ''), 'Unknown') AS loantype, COALESCE(l.loan_amt, 0) AS amt
                   FROM loan_master l LEFT JOIN member_master m ON m.mbno = l.mbno
                  WHERE l.loancaseno::text LIKE $1 OR l.mbno::text = $2
                  ORDER BY (COALESCE(l.balance, 0) <> 0) DESC, l.loancaseno DESC LIMIT 50`, [prefix, digits]),
            this.dataSource.query(
                `SELECT s.acc_no::text AS no, s.mbno::text AS mbno, ${name} AS name, COALESCE(s.balance, 0) AS balance, COALESCE(s.status, '') AS status
                   FROM sbmaster s LEFT JOIN member_master m ON m.mbno::text = s.mbno::text
                  WHERE s.acc_no::text LIKE $1 OR s.mbno::text = $2 ORDER BY s.acc_no LIMIT 50`, [prefix, digits]),
            this.dataSource.query(
                `SELECT f.account_number::text AS no, f.mbno::text AS mbno, ${name} AS name, COALESCE(f.fdamount, 0) AS balance, COALESCE(f.status, '') AS status
                   FROM fdmaster f LEFT JOIN member_master m ON m.mbno = f.mbno
                  WHERE f.fdrdflag = 'R' AND (f.account_number::text LIKE $1 OR f.mbno::text = $2) ORDER BY f.account_number LIMIT 50`, [prefix, digits]),
        ]);

        const out: Array<{ kind: 'loan' | 'sb' | 'rd'; accountNo: string; memberNo: string; memberName: string; balance: number; status: string; extra: string }> = [];
        for (const r of loans) out.push({ kind: 'loan', accountNo: r.no, memberNo: r.mbno, memberName: r.name ?? '', balance: Number(r.balance), status: Number(r.balance) === 0 ? 'Closed' : 'Running', extra: `Type ${r.loantype} · Sanctioned ${Number(r.amt)}` });
        for (const r of sbs) out.push({ kind: 'sb', accountNo: r.no, memberNo: r.mbno, memberName: r.name ?? '', balance: Number(r.balance), status: r.status, extra: '' });
        for (const r of rds) out.push({ kind: 'rd', accountNo: r.no, memberNo: r.mbno, memberName: r.name ?? '', balance: Number(r.balance), status: r.status, extra: '' });
        return out;
    }

    /**
     * Get member details by member number
     */
    async getMemberDetailsByNumber(memberNo: string) {
        try {
            const query = `
        SELECT
          m.mbno,
          m.prefix,
          REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as fullname,
          m.f_name,
          m.m_name,
          m.l_name,
          m.fathers_name,
          m.sex,
          m.officeno,
          m.wingno,
          m.pfno,
          m.desig,
          m.present_address,
          m.permanent_address,
          m.age,
          TO_CHAR(m.dob::date, 'YYYY-MM-DD') as dob,
          TO_CHAR(m.date_of_retirement::date, 'YYYY-MM-DD') as dor,
          TO_CHAR(m.memb_date::date, 'YYYY-MM-DD') as memb_date,
          TO_CHAR(m.date_of_retirement::date, 'YYYY-MM-DD') as date_of_retirement,
          TO_CHAR(m.declare_date::date, 'YYYY-MM-DD') as declare_date,
          -- ES-882: joining date and e-mail were missing here, so Member Master loaded them empty and the next save wiped them
          TO_CHAR(m.date_of_appt::date, 'YYYY-MM-DD') as date_of_appt,
          TO_CHAR(m.date_of_appt::date, 'YYYY-MM-DD') as "joiningDate",
          to_jsonb(m)->>'email' as email,
          TO_CHAR(m.supanuationdate::date, 'YYYY-MM-DD') as supanuationdate,
          m.gross_salary,
          m.basic_pay,
          -- Monthly Contribution and Compulsory Deposit live in the funds table (FUNDSMASTER.MDAMT / CDAMT), as in the legacy
          COALESCE(f.mdamt, 0) AS monthly_contribution,
          COALESCE(f.cdamt, m.compulsory_deposit, 0) AS compulsory_deposit,
          m.share_amount,
          -- Cast category and Member Type: the member's own row (MEMBERCATEGORY), as in the legacy
          COALESCE(NULLIF(m.cast_category, ''), cm.castcategory) AS cast_category,
          mt.membertype AS member_type,
          m.pan_no,
          m.frs_no,
          m.aadharno,
          m.phoneno,
          m.branchmsno,
          m.nominee_name,
          m.nominee_address,
          m.nominee_relation,
          m.flg_insured,
          m.insureamt,
          m.remarks,
          m.dept_name,
          m.isactive,
          m.flg_retire,
          m.signature_image_path,
          EXISTS (SELECT 1 FROM bank_signature b WHERE btrim(b.account_number) = m.mbno::text AND b.signature IS NOT NULL) AS has_bank_signature,
          COALESCE(d.name, 'Unknown Office') as office_name
        FROM member_master m
        LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
        LEFT JOIN LATERAL (SELECT mdamt, cdamt FROM fundsmaster WHERE mbno = m.mbno LIMIT 1) f ON true
        LEFT JOIN LATERAL (SELECT categorycode, membertype FROM membercategory WHERE mbno = m.mbno ORDER BY membertype DESC LIMIT 1) mc ON true
        LEFT JOIN castcategorymaster cm ON cm.id = mc.categorycode
        LEFT JOIN membertypemaster mt ON mt.id = mc.membertype
        WHERE m.mbno = $1
      `;

            const result = await this.dataSource.query(query, [memberNo]);
            return result[0] || null;
        } catch (error) {
            logCaught(this.logger, `Error getting member details`, error);
            throw error;
        }
    }

    /**
     * Find member by member number (for verification)
     */
    async findByMemberNumber(memberNo: string) {
        try {
            const query = `
        SELECT
          m.mbno as memberNo,
          REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as memberName,
          m.isactive as status,
          m.officeno as officeNo,
          COALESCE(d.name, 'Unknown Office') as officeName
        FROM member_master m
        LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
        WHERE m.mbno = $1
      `;

            const result = await this.dataSource.query(query, [memberNo]);
            return result[0] || null;
        } catch (error) {
            logCaught(this.logger, `Error finding member`, error);
            return null;
        }
    }
}
