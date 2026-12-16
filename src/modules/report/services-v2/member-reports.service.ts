import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CREDIT_TYPES_SQL, DEBIT_TYPES_SQL, isCreditType, isDebitType } from './ledger-types';
import { DataSource } from 'typeorm';
import { loanHeadOpeningSql } from '../../loan/loan-opening-balance';
import { parseSafeDate } from '../../shared/utils/date-utils';

/**
 * Member Reports Service - Handles member-focused reports.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from report.service.ts for single responsibility
 */
@Injectable()
export class MemberReportsService {
  constructor(private readonly dataSource: DataSource) { }

  /**
   * Get member profile details
   */
  async getMemberProfile(dto: { memberNo: string }) {
    const { memberNo } = dto;
    if (typeof memberNo !== 'string' || memberNo.trim() === '') {
      throw new BadRequestException('memberNo is required');
    }

    const query = `
      SELECT 
        m.mbno, m.f_name, m.m_name, m.l_name, m.desig, m.present_address, m.dob, m.date_of_retirement AS dor, m.pfno, m.basic_pay,
        m.nominee_name, m.nominee_address, m.nominee_relation, m.isactive,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as full_name,
        d.name as office_name,
        COALESCE(mb.shares, 0) as share_balance,
        COALESCE(mb.compulsory_deposit, 0) as cd_balance,
        COALESCE(mb.regularloan, 0) as regular_loan,
        COALESCE(mb.emergency_loan_balance, 0) as emergency_loan
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN member_balances mb ON m.mbno = mb.mbno
      WHERE m.mbno = $1
    `;

    const result = await this.dataSource.query(query, [memberNo.trim()]);

    if (result.length === 0) {
      throw new NotFoundException(`Member ${memberNo.trim()} not found`);
    }

    const member = result[0];
    return {
      memberNo: member.mbno,
      fullName: member.full_name,
      officeName: member.office_name,
      designation: member.desig,
      address: member.present_address,
      dateOfBirth: member.dob,
      dateOfRetirement: member.dor,
      pfNo: member.pfno,
      basicPay: member.basic_pay,
      nominee: {
        name: member.nominee_name,
        address: member.nominee_address,
        relation: member.nominee_relation
      },
      balances: {
        shares: parseFloat(member.share_balance) || 0,
        compulsoryDeposit: parseFloat(member.cd_balance) || 0,
        regularLoan: parseFloat(member.regular_loan) || 0,
        emergencyLoan: parseFloat(member.emergency_loan) || 0
      },
      isActive: member.isactive === 'Y'
    };
  }

  /**
   * Get member statement
   */
  async getMemberStatement(dto: { memberNo: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
    const { memberNo, fromDate, toDate, limit, offset } = dto;

    // Get member info
    const memberQuery = `
      SELECT 
        m.mbno,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        d.name as office_name
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      WHERE m.mbno = $1
    `;
    const memberResult = await this.dataSource.query(memberQuery, [memberNo]);

    if (memberResult.length === 0) {
      throw new NotFoundException(`Member ${memberNo} not found`);
    }

    const member = memberResult[0];

    // Get total count for pagination
    let countQuery = `SELECT COUNT(*) FROM ledger WHERE mbno = $1`;
    const countParams: any[] = [memberNo];
    if (fromDate) {
      countQuery += ` AND trans_date >= $${countParams.length + 1}`;
      countParams.push(parseSafeDate(fromDate));
    }
    if (toDate) {
      // ES-893: the To date is a whole day; postings carry a time of day, so compare below the next midnight.
      countQuery += ` AND trans_date < ($${countParams.length + 1}::date + INTERVAL '1 day')`;
      countParams.push(parseSafeDate(toDate));
    }
    const totalCountRes = await this.dataSource.query(countQuery, countParams);
    const totalCount = parseInt(totalCountRes[0].count);

    // Get transactions
    let transactionQuery = `
      SELECT 
        trans_date as date,
        trans_type as type,
        code,
        trans_amt as amount,
        narration,
        receipt_vchr_no as voucher_no
      FROM ledger
      WHERE mbno = $1
    `;

    const params: any[] = [memberNo];

    if (fromDate) {
      transactionQuery += ` AND trans_date >= $${params.length + 1}`;
      params.push(parseSafeDate(fromDate));
    }

    if (toDate) {
      transactionQuery += ` AND trans_date < ($${params.length + 1}::date + INTERVAL '1 day')`;
      params.push(parseSafeDate(toDate));
    }

    transactionQuery += ` ORDER BY trans_date ASC, trans_no ASC`;

    if (limit !== undefined) {
      transactionQuery += ` LIMIT $${params.length + 1}`;
      params.push(limit);
    }

    if (offset !== undefined) {
      transactionQuery += ` OFFSET $${params.length + 1}`;
      params.push(offset);
    }

    const transactions = await this.dataSource.query(transactionQuery, params);

    // ES-718: the balances a member carried into the ledger live in fundsmaster, not as ledger rows (share, FRS, RD/CD, FRS 2),
    // and the legacy statement counts them (member 30001358 has no ledger row at all: Shares 100, Kayam FD 1,344,
    // Insurance Deposit 72,744 on the legacy statement). The head names come from the head master, not the code.
    const funds = await this.dataSource.query(
      `SELECT COALESCE(MAX(shareopbal), 0) AS share, COALESCE(MAX(mdopbal), 0) AS md, COALESCE(MAX(cdopbal), 0) AS cd, COALESCE(MAX(md1_opbal), 0) AS md1
         FROM fundsmaster WHERE mbno::numeric = $1::numeric`,
      [memberNo],
    );
    // ES-892: loans carried into the ledger live in loan_master.openbalance (no ledger disbursement row); without them a repaid
    // loan printed a negative balance. Same one-opening-per-loan-type rule as the Member Ledger.
    const loanOpen = await this.dataSource.query(
      `SELECT ${loanHeadOpeningSql('$1::numeric', 'true')} AS rln, ${loanHeadOpeningSql('$1::numeric', 'false')} AS aln`,
      [memberNo],
    );
    const f = Array.isArray(funds) ? funds[0] : undefined;
    const openings = {
      A1002: Math.round((Number(loanOpen?.[0]?.rln) || 0) * 100) / 100,
      A1047: Math.round((Number(loanOpen?.[0]?.aln) || 0) * 100) / 100,
      L1001: Math.round((Number(f?.share) || 0) * 100) / 100,
      L1002: Math.round((Number(f?.md) || 0) * 100) / 100,
      L1004: Math.round((Number(f?.cd) || 0) * 100) / 100,
      L1045: Math.round((Number(f?.md1) || 0) * 100) / 100,
    };
    const codes = [...new Set<string>([...transactions.map((t: any) => String(t.code ?? '').trim()), ...Object.keys(openings)].filter(Boolean))];
    const headRows = await this.dataSource.query(`SELECT code, head_name FROM headmaster WHERE code = ANY($1)`, [codes]);
    const headNames: Record<string, string> = {};
    for (const h of Array.isArray(headRows) ? headRows : []) headNames[String(h.code)] = String(h.head_name ?? h.code);

    return {
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      memberNo: member.mbno,
      memberName: member.member_name,
      officeName: member.office_name,
      fromDate: fromDate || 'Start',
      toDate: toDate || 'End',
      openings,
      headNames,
      transactions: transactions.map((t: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        date: t.date,
        type: t.type,
        code: t.code,
        amount: parseFloat(t.amount) || 0,
        narration: t.narration,
        voucherNo: t.voucher_no
      }))
    };
  }

  /**
   * Get voters list
   */
  async getVotersList(dto: {
    division?: string;
    branch?: string;
    memberStatus?: string;
    sortBy?: string;
    search?: string;
    limit?: number;
    offset?: number
  }) {
    const { division, branch, memberStatus, sortBy, search, limit, offset } = dto;

    let baseQuery = `
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN (SELECT DISTINCT ON (mbno) * FROM member_balances WHERE mbno IS NOT NULL ORDER BY mbno) mb ON m.mbno = mb.mbno
      WHERE 1=1
        AND NOT EXISTS (SELECT 1 FROM member_master m2 WHERE m2.mbno = m.mbno AND m2.ctid < m.ctid)
    `;

    const params: any[] = [];
    let whereClause = '';

    if (division) {
      whereClause += ` AND d.name = $${params.length + 1}`;
      params.push(division);
    }

    if (branch) {
      // Branches are stored as officeno in member_master
      whereClause += ` AND m.officeno = $${params.length + 1}`;
      params.push(branch);
    }

    if (search) {
      // Search by member number or name
      whereClause += ` AND (
        CAST(m.mbno AS TEXT) ILIKE $${params.length + 1} OR
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') ILIKE $${params.length + 1}
      )`;
      params.push(`%${search}%`);
    }

    if (memberStatus === 'ACTIVE') {
      whereClause += ` AND (m.isactive = 'Y' OR m.isactive = '1')`;
    } else if (memberStatus === 'INACTIVE') {
      whereClause += ` AND (m.isactive = 'N' OR m.isactive = '0' OR m.isactive = '' OR m.isactive IS NULL)`;
    }
    // If memberStatus is 'ALL' or undefined, don't add any filter (show all members)

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let orderBy = 'm.mbno'; // Simple ordering by member number
    if (sortBy === 'NAME') {
      orderBy = 'member_name';
    } else if (sortBy === 'DOJ') {
      orderBy = 'm.memb_date DESC';
    }

    let query = `
      SELECT 
        ROW_NUMBER() OVER (ORDER BY ${orderBy}) as row_num,
        m.mbno as member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        m.desig as designation,
        d.name as office_name,
        m.officeno as office_no,
        m.gross_salary as basic_pay,
        m.memb_date as membership_date,
        COALESCE(mb.shares, 0) as share_balance,
        m.isactive
      ${baseQuery} ${whereClause}
      ORDER BY ${orderBy}
    `;

    const queryParams = [...params];
    if (limit !== undefined) {
      query += ` LIMIT $${queryParams.length + 1}`;
      queryParams.push(limit);
    }

    if (offset !== undefined) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(offset);
    }

    const result = await this.dataSource.query(query, queryParams);

    return {
      success: true,
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((m: any, idx: number) => ({
        key: m.row_num ? m.row_num.toString() : `${m.member_no}-${idx}`,
        memberNo: m.member_no,
        memberName: m.member_name,
        designation: m.designation,
        officeName: m.office_name,
        officeNo: m.office_no,
        basicPay: parseFloat(m.basic_pay) || 0,
        membershipDate: m.membership_date,
        shareBalance: parseFloat(m.share_balance) || 0,
        isActive: m.isactive === 'Y' || m.isactive === '1'
      }))
    };
  }

  /**
   * Get member balance range report (members with balance in a range)
   */
  async getMemberBalanceRangeReport(dto: { minBalance: number; maxBalance: number; limit?: number; offset?: number }) {
    const { minBalance, maxBalance, limit, offset } = dto;
    if (!Number.isFinite(Number(minBalance)) || !Number.isFinite(Number(maxBalance))) {
      throw new BadRequestException('minBalance and maxBalance must be numbers');
    }
    if (Number(minBalance) > Number(maxBalance)) {
      throw new BadRequestException('minBalance cannot be greater than maxBalance');
    }

    const baseQuery = `
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN (SELECT DISTINCT ON (mbno) * FROM member_balances WHERE mbno IS NOT NULL ORDER BY mbno) mb ON m.mbno = mb.mbno
      WHERE m.isactive = 'Y'
        AND NOT EXISTS (SELECT 1 FROM member_master m2 WHERE m2.mbno = m.mbno AND m2.ctid < m.ctid)
        AND (COALESCE(mb.shares, 0) + COALESCE(mb.compulsory_deposit, 0)) >= $1
        AND (COALESCE(mb.shares, 0) + COALESCE(mb.compulsory_deposit, 0)) <= $2
    `;

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery}`, [minBalance, maxBalance]);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT 
        m.mbno,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        d.name as office_name,
        (COALESCE(mb.shares, 0) + COALESCE(mb.compulsory_deposit, 0)) as total_balance
      ${baseQuery}
      ORDER BY (COALESCE(mb.shares, 0) + COALESCE(mb.compulsory_deposit, 0)) DESC
    `;

    const params: any[] = [minBalance, maxBalance];
    if (limit !== undefined) {
      query += ` LIMIT $${params.length + 1}`;
      params.push(limit);
    }

    if (offset !== undefined) {
      query += ` OFFSET $${params.length + 1}`;
      params.push(offset);
    }

    const result = await this.dataSource.query(query, params);

    return {
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((m: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: m.mbno,
        memberName: m.member_name,
        officeName: m.office_name,
        totalBalance: parseFloat(m.total_balance) || 0
      }))
    };
  }

  /**
   * Annual member statement as on a date (ES-951).
   *
   * It used to read the annualstatement table, which nothing ever fills, so the report was always empty and the As-on
   * date was ignored. It is now worked out from the live balances for the chosen date: the member's CURRENT stored
   * balance (member_balances, loan_master) is wound back by what the ledger / loan repayment ledger moved AFTER the date.
   * "Op" figures are the same thing as on the day before the financial year (the one that contains the date) started.
   *   Thrift = compulsory deposit (L1004), thrift interest = the year's interest credited to it,
   *   Share = L1001, Welfare = FRS balance (MD L1002 + MD1 L1045),
   *   Regular loan = RLN loans, Term loan = every other loan type; only loans paid out on or before the date count.
   * A date before the migration is only as good as the ledger history that exists for the member.
   */
  async getAnnualMemberStatement(dto: { wingNo?: string; officeNo?: string; asOnDate?: string }) {
    const { wingNo, officeNo } = dto;
    const asOnText = String(dto.asOnDate ?? '').trim().slice(0, 10);
    const asOn = /^\d{4}-\d{2}-\d{2}$/.test(asOnText) ? asOnText : null;

    // the financial year that holds the date (yearend), else the April-March year of the date
    const asOnDate: string = asOn ?? (await this.dataSource.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d`))[0].d;
    const fy = await this.dataSource.query(
      `SELECT to_char(start_date::date, 'YYYY-MM-DD') AS s FROM yearend WHERE $1::date BETWEEN start_date::date AND end_date::date ORDER BY start_date LIMIT 1`,
      [asOnDate],
    );
    const y = Number(asOnDate.slice(0, 4)); const m = Number(asOnDate.slice(5, 7));
    const fyStart: string = fy[0]?.s ?? `${m >= 4 ? y : y - 1}-04-01`;

    const params: any[] = [asOnDate, fyStart];
    let filter = '';
    if (wingNo) { params.push(wingNo); filter += ` AND mm.wingno = $${params.length}`; }
    if (officeNo) { params.push(officeNo); filter += ` AND mm.officeno::text = $${params.length}`; }

    const query = `
      WITH mv AS (
        SELECT l.mbno,
          SUM(CASE WHEN l.code='L1004' AND l.trans_date::date > $1::date THEN s.v ELSE 0 END) AS cd_after_cur,
          SUM(CASE WHEN l.code='L1004' THEN s.v ELSE 0 END)                                    AS cd_after_op,
          SUM(CASE WHEN l.code='L1001' AND l.trans_date::date > $1::date THEN s.v ELSE 0 END) AS sh_after_cur,
          SUM(CASE WHEN l.code='L1001' THEN s.v ELSE 0 END)                                    AS sh_after_op,
          SUM(CASE WHEN l.code IN ('L1002','L1045') AND l.trans_date::date > $1::date THEN s.v ELSE 0 END) AS wf_after_cur,
          SUM(CASE WHEN l.code IN ('L1002','L1045') THEN s.v ELSE 0 END)                                    AS wf_after_op,
          SUM(CASE WHEN l.code='L1004' AND l.trans_date::date BETWEEN $2::date AND $1::date
                    AND l.trans_type='CR' AND l.narration ILIKE '%INTT ON%COMPULSORY%' THEN l.trans_amt ELSE 0 END) AS cd_intt_cur
        FROM ledger l
        CROSS JOIN LATERAL (SELECT CASE l.trans_type WHEN 'CR' THEN l.trans_amt WHEN 'DR' THEN -l.trans_amt ELSE 0 END AS v) s
        WHERE l.code IN ('L1004','L1001','L1002','L1045') AND l.mbno > 0
          AND l.trans_date::date >= $2::date -- everything that moved since the day before the year began
        GROUP BY l.mbno
      ),
      ln AS (
        SELECT lm.mbno,
          SUM(CASE WHEN UPPER(lm.loantype)='RLN' THEN lm.balance::numeric + COALESCE(r.after_cur,0) ELSE 0 END) AS rl_cur,
          SUM(CASE WHEN UPPER(lm.loantype)<>'RLN' THEN lm.balance::numeric + COALESCE(r.after_cur,0) ELSE 0 END) AS tl_cur
        FROM loan_master lm
        LEFT JOIN LATERAL (SELECT SUM(principal_amount) AS after_cur FROM loan_repayment_ledger rl
                            WHERE rl.mbno = lm.mbno AND rl.loancaseno::text = lm.loancaseno::text AND rl.payment_date > $1::date) r ON true
        WHERE lm.payment_date::date <= $1::date
        GROUP BY lm.mbno
      )
      SELECT mm.mbno AS "memberNo",
        REGEXP_REPLACE(TRIM(COALESCE(mm.f_name,'') || ' ' || COALESCE(mm.m_name,'') || ' ' || COALESCE(mm.l_name,'')), '\\s+', ' ', 'g') AS "memberName",
        mm.wingno AS "wingNo", mm.officeno AS "officeNo",
        COALESCE(mb.compulsory_deposit,0) - COALESCE(mv.cd_after_cur,0) AS "curThriftAmount",
        COALESCE(mb.compulsory_deposit,0) - COALESCE(mv.cd_after_op,0)  AS "opThriftAmount",
        COALESCE(mv.cd_intt_cur,0)                                      AS "curThriftInterest",
        COALESCE(mb.shares,0) - COALESCE(mv.sh_after_cur,0)             AS "curShareAmount",
        COALESCE(mb.shares,0) - COALESCE(mv.sh_after_op,0)              AS "opShareAmount",
        COALESCE(mb.frsbalance,0) - COALESCE(mv.wf_after_cur,0)         AS "curWelfareAmount",
        COALESCE(mb.frsbalance,0) - COALESCE(mv.wf_after_op,0)          AS "opWelfareAmount",
        COALESCE(ln.rl_cur,0) AS "regularLoanBalance",
        COALESCE(ln.tl_cur,0) AS "termLoanBalance"
      FROM member_master mm
      LEFT JOIN member_balances mb ON mb.mbno::numeric = mm.mbno::numeric
      LEFT JOIN mv ON mv.mbno = mm.mbno
      LEFT JOIN ln ON ln.mbno = mm.mbno
      WHERE (COALESCE(mb.compulsory_deposit,0) <> 0 OR COALESCE(mb.shares,0) <> 0 OR COALESCE(mb.frsbalance,0) <> 0
             OR mv.mbno IS NOT NULL OR ln.mbno IS NOT NULL)${filter}
      ORDER BY mm.mbno`;
    const result = await this.dataSource.query(query, params);
    const n = (v: any) => Math.round((parseFloat(v) || 0) * 100) / 100;
    // a member whose every figure is zero on that date has nothing to show
    const rows = result.filter((r: any) => ['curThriftAmount', 'opThriftAmount', 'curThriftInterest', 'curShareAmount', 'opShareAmount', 'curWelfareAmount', 'opWelfareAmount', 'regularLoanBalance', 'termLoanBalance'].some((k) => n(r[k]) !== 0));

    // Fetch Society Details
    const societyDetails = await this.dataSource.query('SELECT * FROM society_details LIMIT 1');
    const society = societyDetails[0] || {};

    return {
      asOnDate,
      financialYearStart: fyStart,
      reportData: rows.map((item: any, index: number) => ({
        key: index.toString(),
        accountNo: item.memberNo,
        opThriftAmount: n(item.opThriftAmount),
        curThriftAmount: n(item.curThriftAmount),
        curThriftInterest: n(item.curThriftInterest),
        opThriftInterest: 0, // the previous year's interest is already inside the opening thrift balance
        opShareAmount: n(item.opShareAmount),
        curShareAmount: n(item.curShareAmount),
        opWelfareAmount: n(item.opWelfareAmount),
        curWelfareAmount: n(item.curWelfareAmount),
        regularLoanBalance: n(item.regularLoanBalance),
        termLoanBalance: n(item.termLoanBalance),
        memberNo: item.memberNo,
        memberName: item.memberName,
      })),
      societyName: society.name || 'EMP ESPAT EMPLOYEES CO-OP CREDIT SOCIETY LTD.',
      societyAddress: society.address || 'Sector 27A, Nigdi, Pradhikaran, Pune - 411044',
    };
  }

  /**
   * Get yearly member statement
   */
  async getYearlyMemberStatement(dto: { fromDate: string; toDate: string; wingNo?: string; officeNo?: string; fromMemberNo: string; toMemberNo: string; sortBy?: string }) {
    let { fromMemberNo, toMemberNo, wingNo, officeNo, sortBy = 'MBNO' } = dto;

    // Auto-swap if fromMemberNo > toMemberNo
    const fromNum = parseFloat(fromMemberNo);
    const toNum = parseFloat(toMemberNo);
    // ES-974: text member numbers used to reach the SQL cast and came back as a generic "Database Error"
    if (!Number.isFinite(fromNum) || !Number.isFinite(toNum) || fromNum < 0 || toNum < 0) {
      throw new BadRequestException('From and To member numbers must be numbers');
    }
    if (fromNum > toNum) {
      [fromMemberNo, toMemberNo] = [toMemberNo, fromMemberNo];
    }

    // ES-974: the To date was never used and the figures came from member_balances, which is not kept in step with the
    // ledger (75 members differed from loan_master). Share / CD / FRS are now the balance carried into the ledger
    // (fundsmaster) plus the ledger movement up to the whole To day, the same basis as Account Balance; the loans are the
    // running balance of loan_master (the loan master keeps no history, so loans are today's balance).
    const toDateText = dto.toDate ? String(dto.toDate).slice(0, 10) : '';
    const hasAsOn = /^\d{4}-\d{2}-\d{2}$/.test(toDateText);
    const params: any[] = [Math.min(fromNum, toNum), Math.max(fromNum, toNum)];
    let asOnClause = '';
    if (hasAsOn) {
      params.push(toDateText);
      asOnClause = ` AND trans_date::date <= $${params.length}::date`;
    }

    let filter = '';
    if (wingNo) {
      params.push(wingNo);
      filter += ` AND mm.wingno = $${params.length}`;
    }
    if (officeNo) {
      params.push(officeNo);
      filter += ` AND mm.officeno::text = $${params.length}`;
    }

    const orderBy = sortBy === 'NAME' ? `"memberName" ASC, mm.mbno ASC` : `mm.mbno ASC`;

    const query = `
      WITH f AS (
        SELECT mbno, MAX(COALESCE(shareopbal, 0)) AS sh, MAX(COALESCE(cdopbal, 0)) AS cd
        FROM fundsmaster WHERE mbno BETWEEN $1::numeric AND $2::numeric GROUP BY mbno
      ),
      l AS (
        SELECT mbno,
          SUM(CASE WHEN code = 'L1001' THEN CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END ELSE 0 END) AS sh,
          SUM(CASE WHEN code = 'L1004' THEN CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END ELSE 0 END) AS cd
        FROM ledger
        WHERE mbno BETWEEN $1::numeric AND $2::numeric AND code IN ('L1001', 'L1004') AND trans_type IN ('CR', 'R', 'DR', 'P')${asOnClause}
        GROUP BY mbno
      ),
      ln AS (
        SELECT mbno,
          SUM(CASE WHEN loantype = 'RLN' THEN COALESCE(balance, 0) ELSE 0 END) AS rl,
          SUM(CASE WHEN loantype IN ('ALN', 'ELN') THEN COALESCE(balance, 0) ELSE 0 END) AS el
        FROM loan_master WHERE mbno BETWEEN $1::numeric AND $2::numeric GROUP BY mbno
      )
      SELECT mm.mbno as "memberNo",
        TRIM(CONCAT(COALESCE(mm.f_name, ''), ' ', COALESCE(mm.m_name, ''), ' ', COALESCE(mm.l_name, ''))) as "memberName",
        COALESCE(f.sh, 0) + COALESCE(l.sh, 0) as "shares",
        COALESCE(f.cd, 0) + COALESCE(l.cd, 0) as "compulsoryDeposit",
        COALESCE(ln.rl, 0) as "regularLoan",
        COALESCE(ln.el, 0) as "emergencyLoan"
      FROM member_master mm
      LEFT JOIN f ON f.mbno = mm.mbno
      LEFT JOIN l ON l.mbno = mm.mbno
      LEFT JOIN ln ON ln.mbno = mm.mbno
      WHERE mm.mbno BETWEEN $1::numeric AND $2::numeric${filter}
      ORDER BY ${orderBy}
    `;

    const result = await this.dataSource.query(query, params);

    // Fetch Society Details
    const societyDetails = await this.dataSource.query('SELECT * FROM society_details LIMIT 1');
    const society = societyDetails[0] || {};

    return {
      data: result.map((item, index) => ({
        key: index.toString(),
        memberNo: item.memberNo,
        memberName: item.memberName || 'Unknown',
        shares: parseFloat(item.shares || 0).toFixed(2),
        compulsoryDeposit: parseFloat(item.compulsoryDeposit || 0).toFixed(2),
        regularLoan: parseFloat(item.regularLoan || 0).toFixed(2),
        emergencyLoan: parseFloat(item.emergencyLoan || 0).toFixed(2)
      })),
      societyName: society.name || 'EMP ESPAT EMPLOYEES CO-OP CREDIT SOCIETY LTD.',
      societyAddress: society.address || 'Sector 27A, Nigdi, Pradhikaran, Pune - 411044',
    };
  }

  /**
   * Get member ledger
   */
  async getMemberLedger(dto: { memberNo: string; fromDate: string; toDate: string; headCode?: string }) {
    const { memberNo, fromDate, toDate, headCode } = dto;

    let query = `
      SELECT 
        l.trans_date as "transDate",
        l.trans_type as "transType",
        l.code as "code",
        l.trans_amt as "transAmt",
        l.narration as "narration",
        l.receipt_vchr_no as "voucherNo",
        l.ledgerid as "transTime"
      FROM ledger l
      WHERE l.mbno = $1
      AND l.trans_date >= $2::date
      AND l.trans_date::date <= $3::date
    `;

    const params: any[] = [memberNo, parseSafeDate(fromDate), parseSafeDate(toDate)];

    // Add head code filter if provided
    if (headCode) {
      query += ` AND l.code = $4`;
      params.push(headCode);
    }

    query += ` ORDER BY l.trans_date ASC, l.ledgerid ASC`;

    const result = await this.dataSource.query(query, params);

    // Calculate running balance
    let runningBalance = 0;

    return result.map((item, index) => {
      const amount = parseFloat(item.transAmt || 0);

      // Update running balance based on transaction type
      // legacy rows: R = credit, P = debit (same rule as everywhere else, ES-424)
      if (isCreditType(item.transType)) {
        runningBalance += amount;
      } else if (isDebitType(item.transType)) {
        runningBalance -= amount;
      }

      return {
        key: index.toString(),
        transDate: item.transDate,
        transType: item.transType,
        code: item.code,
        transAmt: amount.toFixed(2),
        narration: item.narration || '',
        voucherNo: item.voucherNo || '',
        runningBalance: runningBalance.toFixed(2)
      };
    });
  }

  /**
   * Get jotting report (quick summary)
   */
  async getJottingReport(dto: { wingNo?: string; officeNo?: string; loanType?: string; limit?: number; offset?: number }) {
    const { wingNo, officeNo, loanType, limit, offset } = dto;

    const baseQuery = `
      FROM member_master m
      LEFT JOIN (SELECT DISTINCT ON (mbno) * FROM member_balances WHERE mbno IS NOT NULL ORDER BY mbno) mb ON m.mbno = mb.mbno
      WHERE m.isactive = 'Y'
        AND NOT EXISTS (SELECT 1 FROM member_master m2 WHERE m2.mbno = m.mbno AND m2.ctid < m.ctid)
    `;

    const params: any[] = [];
    let whereClause = '';

    if (wingNo) {
      whereClause += ` AND m.wingno = $${params.length + 1}`;
      params.push(wingNo);
    }

    if (officeNo) {
      whereClause += ` AND m.officeno = $${params.length + 1}`;
      params.push(officeNo);
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT 
        m.mbno,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        COALESCE(mb.shares, 0) as shares,
        COALESCE(mb.compulsory_deposit, 0) as cd,
        COALESCE(mb.regularloan, 0) as regular_loan,
        COALESCE(mb.emergency_loan_balance, 0) as emergency_loan
      ${baseQuery} ${whereClause}
      ORDER BY m.mbno
    `;

    const queryParams = [...params];
    const finalLimit = limit || 500; // Default to 500 if not specified
    query += ` LIMIT $${queryParams.length + 1}`;
    queryParams.push(finalLimit);

    if (offset !== undefined) {
      query += ` OFFSET $${queryParams.length + 1}`;
      queryParams.push(offset);
    }

    const result = await this.dataSource.query(query, queryParams);

    return {
      metadata: {
        totalCount,
        limit: finalLimit,
        offset: offset || 0
      },
      data: result.map((m: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: m.mbno,
        memberName: m.member_name,
        shares: parseFloat(m.shares) || 0,
        compulsoryDeposit: parseFloat(m.cd) || 0,
        regularLoan: parseFloat(m.regular_loan) || 0,
        emergencyLoan: parseFloat(m.emergency_loan) || 0
      }))
    };
  }

  /**
   * Get account balance report by member range
   */
  /**
   * Account Balance (legacy "Member Balance"): one line per member in a member-number range with the balances the member
   * holds today. Share, compulsory deposit and FRS are the balance carried into the ledger (fundsmaster) plus the ledger
   * movement; the loans are the running balance of the loan master. It used to read the member_balances table, which is
   * not kept in step with the ledger (610031566 showed a regular loan of 2,00,000 and no emergency loan, other members
   * a flat 0), and returned only one figure, so the window could not draw a single line.
   */
  async getAccountBalanceReport(dto: { fromAccountNo: string; toAccountNo: string }) {
    const fromNum = Number(dto?.fromAccountNo);
    const toNum = Number(dto?.toAccountNo);
    const blank = (v: any) => v === undefined || v === null || String(v).trim() === '';
    if (blank(dto?.fromAccountNo) || blank(dto?.toAccountNo) || !Number.isFinite(fromNum) || !Number.isFinite(toNum) || fromNum < 0 || toNum < 0) {
      throw new BadRequestException('From and To member numbers must be numbers');
    }
    // the legacy lets the range be typed either way round
    const lo = Math.min(fromNum, toNum);
    const hi = Math.max(fromNum, toNum);

    const result = await this.dataSource.query(`
      WITH m AS (
        SELECT mbno, TRIM(CONCAT(COALESCE(prefix, ''), ' ', COALESCE(f_name, ''), ' ', COALESCE(m_name, ''), ' ', COALESCE(l_name, ''))) AS nm
        FROM member_master WHERE mbno BETWEEN $1::numeric AND $2::numeric
      ),
      f AS (
        SELECT mbno, MAX(COALESCE(shareopbal, 0)) AS sh, MAX(COALESCE(cdopbal, 0)) AS cd,
               MAX(COALESCE(mdopbal, 0)) + MAX(COALESCE(md1_opbal, 0)) AS frs
        FROM fundsmaster WHERE mbno BETWEEN $1::numeric AND $2::numeric GROUP BY mbno
      ),
      l AS (
        SELECT mbno,
          SUM(CASE WHEN code = 'L1001' THEN CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END ELSE 0 END) AS sh,
          SUM(CASE WHEN code = 'L1004' THEN CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END ELSE 0 END) AS cd,
          SUM(CASE WHEN code IN ('L1002', 'L1045') THEN CASE WHEN trans_type IN ('CR', 'R') THEN trans_amt ELSE -trans_amt END ELSE 0 END) AS frs
        FROM ledger
        WHERE mbno BETWEEN $1::numeric AND $2::numeric AND code IN ('L1001', 'L1004', 'L1002', 'L1045') AND trans_type IN ('CR', 'R', 'DR', 'P')
        GROUP BY mbno
      ),
      ln AS (
        SELECT mbno,
          SUM(CASE WHEN loantype = 'RLN' THEN COALESCE(balance, 0) ELSE 0 END) AS rl,
          SUM(CASE WHEN loantype IN ('ALN', 'ELN') THEN COALESCE(balance, 0) ELSE 0 END) AS el
        FROM loan_master WHERE mbno BETWEEN $1::numeric AND $2::numeric GROUP BY mbno
      )
      SELECT m.mbno AS "memberNo", m.nm AS "memberName",
             COALESCE(f.sh, 0) + COALESCE(l.sh, 0) AS "shares",
             COALESCE(f.cd, 0) + COALESCE(l.cd, 0) AS "compulsoryDeposit",
             COALESCE(f.frs, 0) + COALESCE(l.frs, 0) AS "frsBalance",
             COALESCE(ln.rl, 0) AS "regularLoan",
             COALESCE(ln.el, 0) AS "emergencyLoan"
      FROM m LEFT JOIN f ON f.mbno = m.mbno LEFT JOIN l ON l.mbno = m.mbno LEFT JOIN ln ON ln.mbno = m.mbno
      ORDER BY m.mbno
    `, [lo, hi]);

    const r2 = (v: any) => Math.round((Number(v) || 0) * 100) / 100;
    return result.map((r: any, idx: number) => {
      const shares = r2(r.shares), cd = r2(r.compulsoryDeposit), frs = r2(r.frsBalance), rl = r2(r.regularLoan), el = r2(r.emergencyLoan);
      return {
        key: String(idx),
        memberNo: String(Number(r.memberNo)),
        memberName: String(r.memberName ?? '').trim(),
        shares,
        compulsoryDeposit: cd,
        frsBalance: frs,
        regularLoan: rl,
        emergencyLoan: el,
        netBalance: r2(shares + cd + frs - rl - el),
      };
    });
  }
}
