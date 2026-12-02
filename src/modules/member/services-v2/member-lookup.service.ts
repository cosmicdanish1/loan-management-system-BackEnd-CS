import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MemberLookupResponseDto } from '../dto/member-lookup.dto';

/**
 * Member Lookup Service - Handles member search and lookup operations.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from member.service.ts for single responsibility
 */
@Injectable()
export class MemberLookupService {
    constructor(private readonly dataSource: DataSource) { }

    /**
     * Lookup members for loan application and other forms
     */
    async lookupMembers(search?: string, limit?: number, offset?: number, has?: string): Promise<MemberLookupResponseDto[]> {
        try {
            console.log('[MemberLookup] Looking up members with search:', search, 'limit:', limit, 'offset:', offset);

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

            const query = `
        SELECT DISTINCT
          m.mbno as memberNo,
          REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as memberName,
          m.officeno as officeNo,
          m.wingno as wingNo,
          COALESCE(d.name, 'Unknown Office') as officeName
        FROM member_master m
        LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
        WHERE (m.isactive = 'Y' OR m.isactive = '1') AND m.mbno IS NOT NULL
        ${searchClause}
        ${hasClause}
        ORDER BY REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g')
        LIMIT $1 OFFSET $2
      `;

            console.log('[MemberLookup] Executing query with limit:', actualLimit, 'offset:', actualOffset);
            const result = await this.dataSource.query(query, params);
            console.log('[MemberLookup] Query result count:', result.length);

            const mappedResult = result.map((member: any) => ({
                memberNo: member.memberno,
                memberName: member.membername,
                officeNo: member.officeno,
                wingNo: member.wingno,
                officeName: member.officename
            }));

            console.log('[MemberLookup] Mapped result count:', mappedResult.length);
            return mappedResult;
        } catch (error) {
            console.error('[MemberLookup] Error in lookupMembers:', error);
            // Do not hide a database failure as "no members found": the caller must see that the lookup failed (ES-402)
            throw error;
        }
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
            console.error('[MemberLookup] Error getting member details:', error);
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
            console.error('[MemberLookup] Error finding member:', error);
            return null;
        }
    }
}
