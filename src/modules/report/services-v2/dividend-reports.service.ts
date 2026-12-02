import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { parseSafeDate } from '../../shared/utils/date-utils';

/**
 * Dividend Reports Service - Handles dividend and interest reports.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from report.service.ts for single responsibility
 */
@Injectable()
export class DividendReportsService {
  constructor(private readonly dataSource: DataSource) { }

  /**
   * Get dividend report
   */
  async getDividendReport(dto: { year: number; wingNo?: string; officeNo?: string; dividendRate?: number; limit?: number; offset?: number }) {
    const { year, wingNo, officeNo, dividendRate = 10, limit, offset } = dto;
    // A rate is a percentage of the share capital: 0 to 100 (ES-328). 250% or -5% would print wrong dividends.
    const rate = Number(dividendRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw new BadRequestException('dividendRate must be a number from 0 to 100');
    }

    const baseQuery = `
      FROM member_master m
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN member_balances mb ON m.mbno = mb.mbno
      LEFT JOIN dividend_master div ON m.mbno::text = div.mbno AND div.year = $1
      WHERE m.isactive = 'Y' AND COALESCE(mb.shares, 0) > 0
    `;

    const params: any[] = [year];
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

    // Add dividendRate to params for the main query
    const dividendRateParamIndex = params.length + 1;
    params.push(dividendRate);

    let query = `
      SELECT 
        m.mbno as member_no,
        REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') as member_name,
        m.desig as designation,
        d.name as office_name,
        COALESCE(mb.shares, 0) as share_balance,
        COALESCE(div.dividend_amount, COALESCE(mb.shares, 0) * $${dividendRateParamIndex} / 100) as dividend_amount,
        COALESCE(div.dividend_rate, $${dividendRateParamIndex}) as dividend_rate,
        (div.id IS NOT NULL) as is_calculated,
        (div.is_paid = 'Y') as is_paid,
        (div.credited_at IS NOT NULL) as is_credited
      ${baseQuery} ${whereClause}
      ORDER BY m.mbno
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
      data: result.map((r: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: r.member_no,
        memberName: r.member_name,
        wing: r.office_name,
        office: r.office_name,
        designation: r.designation || '',
        shareAmount: parseFloat(r.share_balance) || 0,
        dividendAmount: parseFloat(r.dividend_amount) || 0,
        dividendRate: parseFloat(r.dividend_rate) || 0,
        // ES-598: a row without a calculated dividend is only an estimate (today's shares x the typed rate / 100);
        // the official figure is the committed Dividend Calculation (Total Product x rate / 1200).
        status: r.is_paid ? 'Paid in cash' : r.is_credited ? 'Credited to Share Value' : r.is_calculated ? 'Calculated' : 'Estimate (not calculated)',
        isEstimate: !r.is_calculated,
      })),
      calculatedCount: result.filter((r: any) => r.is_calculated).length,
    };
  }

  /**
   * Get dividend paid report
   */
  async getDividendPaid(dto: { year: number; wingNo?: string; fromDate?: string; toDate?: string; limit?: number; offset?: number }) {
    const { year, wingNo, fromDate, toDate, limit, offset } = dto;

    const baseQuery = `
      FROM dividend_master div
      LEFT JOIN member_master m ON m.mbno::text = div.mbno
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      WHERE (div.is_paid = 'Y' OR div.credited_at IS NOT NULL)
    `; // ES-597: a dividend credited to Share Value is a payout too, so it is listed with its own mode

    const params: any[] = [];
    let whereClause = '';

    // If year is provided but no dates, we could use year, but dates are preferred for strict ranges
    if (!fromDate && !toDate) {
      whereClause += ` AND div.year = $${params.length + 1}`;
      params.push(year);
    }

    if (fromDate) {
      whereClause += ` AND COALESCE(div.payment_date, div.credited_at) >= $${params.length + 1}`;
      params.push(parseSafeDate(fromDate));
    }

    if (toDate) {
      whereClause += ` AND COALESCE(div.payment_date, div.credited_at) <= $${params.length + 1}`;
      params.push(parseSafeDate(toDate));
    }

    if (wingNo) {
      whereClause += ` AND m.wingno = $${params.length + 1}`;
      params.push(wingNo);
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT
        m.mbno as member_no,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        d.name as office_name,
        div.dividend_amount,
        COALESCE(div.payment_date, div.credited_at) as payment_date,
        CASE WHEN div.is_paid = 'Y' THEN div.payment_mode ELSE 'CREDITED TO SHARE VALUE' END as payment_mode,
        div.cheque_no,
        div.voucher_no
      ${baseQuery} ${whereClause}
      ORDER BY COALESCE(div.payment_date, div.credited_at) DESC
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
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((r: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: r.member_no,
        memberName: r.member_name,
        officeName: r.office_name,
        dividendAmount: parseFloat(r.dividend_amount) || 0,
        paymentDate: r.payment_date,
        paymentMode: r.payment_mode,
        chequeNo: r.cheque_no,
        voucherNo: r.voucher_no
      }))
    };
  }

  /**
   * Get dividend warrant
   */
  async getDividendWarrant(dto: { memberNo?: string; year: number; wingNo?: string; officeNo?: string; fromDate?: string; toDate?: string }) {
    const { memberNo, year, wingNo, officeNo, fromDate, toDate } = dto;

    const baseQuery = `
      FROM dividend_master div
      JOIN member_master m ON m.mbno::text = div.mbno
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      LEFT JOIN member_balances mb ON m.mbno = mb.mbno
      WHERE div.year = $1
    `;

    const params: any[] = [year];
    let whereClause = '';

    if (memberNo) {
      whereClause += ` AND m.mbno = $${params.length + 1}`;
      params.push(memberNo);
    }

    if (wingNo) {
      whereClause += ` AND m.wingno = $${params.length + 1}`;
      params.push(wingNo);
    }

    if (officeNo) {
      whereClause += ` AND m.officeno = $${params.length + 1}`;
      params.push(officeNo);
    }

    if (fromDate) {
      whereClause += ` AND div.payment_date >= $${params.length + 1}`;
      params.push(parseSafeDate(fromDate));
    }

    if (toDate) {
      whereClause += ` AND div.payment_date <= $${params.length + 1}`;
      params.push(parseSafeDate(toDate));
    }

    const query = `
      SELECT 
        m.mbno as member_no,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        m.present_address as address,
        d.name as office_name,
        COALESCE(mb.shares, 0) as share_balance,
        div.dividend_amount,
        div.dividend_rate,
        div.cheque_no,
        div.year,
        div.payment_date
      ${baseQuery} ${whereClause}
      ORDER BY m.mbno
    `;

    const result = await this.dataSource.query(query, params);

    return {
      data: result.map((r: any) => ({
        memberNo: r.member_no,
        memberName: r.member_name,
        address: r.address,
        officeName: r.office_name,
        shareBalance: parseFloat(r.share_balance) || 0,
        dividendAmount: parseFloat(r.dividend_amount) || 0,
        dividendRate: parseFloat(r.dividend_rate) || 0,
        chequeNo: r.cheque_no,
        year: r.year,
        paymentDate: r.payment_date
      }))
    };
  }

  /**
   * Get share warrant
   */
  async getShareWarrant(dto: { memberFrom: string; memberTo: string; warrantDate?: string }) {
    let { memberFrom, memberTo, warrantDate } = dto;
    
    // Swap memberFrom and memberTo if they are in wrong order
    if (memberFrom && memberTo) {
      const fromNum = parseFloat(memberFrom);
      const toNum = parseFloat(memberTo);
      if (fromNum > toNum) {
        [memberFrom, memberTo] = [memberTo, memberFrom];
      }
    }
    
    const date = parseSafeDate(warrantDate);

    const query = `
      SELECT 
        mb.srno as "srno",
        mb.mbno as "mbno",
        mb.member_name as "memberName",
        mb.pfno as "pfno",
        mb.officeno as "officeno",
        mb.shares as "shareAmount",
        $3 as "warrantDate"
      FROM member_balances mb
      WHERE mb.mbno::numeric >= $1 AND mb.mbno::numeric <= $2
      AND mb.shares > 0
      ORDER BY mb.mbno::numeric ASC
    `;

    const result = await this.dataSource.query(query, [memberFrom, memberTo, date]);

    return result.map((item, index) => ({
      key: index.toString(),
      srno: (index + 1).toString(),
      mbno: item.mbno,
      memberName: item.memberName || 'Unknown',
      pfno: item.pfno || '-',
      officeno: item.officeno || '-',
      shareAmount: parseFloat(item.shareAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 }),
      warrantDate: item.warrantDate
    }));
  }

  /**
   * Get interest list
   */
  async getInterestList(dto: { year: number; type?: string; wingNo?: string; limit?: number; offset?: number }) {
    const { year, type, wingNo, limit, offset } = dto;

    // Use interestpaid table
    const baseQuery = `
      FROM interestpaid ip
      LEFT JOIN member_master m ON CAST(m.mbno AS text) = CAST(ip.mbno AS text)
      LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
      WHERE EXTRACT(YEAR FROM ip.paydate) = $1
    `;

    const params: any[] = [year];
    let whereClause = '';

    if (wingNo) {
      whereClause += ` AND m.wingno = $${params.length + 1}`;
      params.push(wingNo);
    }

    // Get total count
    const totalCountRes = await this.dataSource.query(`SELECT COUNT(*) ${baseQuery} ${whereClause}`, params);
    const totalCount = parseInt(totalCountRes[0].count);

    let query = `
      SELECT 
        m.mbno as member_no,
        TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.l_name, '')) as member_name,
        d.name as office_name,
        ip.account_number,
        ip.interest as interest_amount,
        ip.paydate,
        ip.opbal as principal_amount
      ${baseQuery} ${whereClause}
      ORDER BY ip.paydate DESC, m.mbno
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
      metadata: {
        totalCount,
        limit: limit || totalCount,
        offset: offset || 0
      },
      data: result.map((r: any, idx: number) => ({
        key: ((offset || 0) + idx).toString(),
        memberNo: r.member_no,
        memberName: r.member_name,
        officeName: r.office_name,
        depositType: 'DEPOSIT',
        principalAmount: parseFloat(r.principal_amount) || 0,
        interestAmount: parseFloat(r.interest_amount) || 0,
        fromDate: r.paydate,
        toDate: r.paydate
      }))
    };
  }

  /**
   * Interest Certificate (legacy Pr_Rpt_GetInterestCertificate): for one member and a period, what the member repaid on the
   * regular loan through demand receipts and the interest the member paid, that is the ledger movement on the income heads
   * marked INTEREST = 'RLN' in the head master (I1002, I1013). The period is From / To dates, as the legacy; a financial
   * year (the year it ends in) is still accepted. It used to read the interest_ledger table with a text member number
   * against a numeric column, so every request failed with "Database operation failed". Unlike the legacy, a member with
   * no regular-loan repayment in the period still gets his interest (the legacy printed nothing for him).
   */
  async getInterestCertificate(dto: { memberNo: string; year?: number; fromDate?: string; toDate?: string }) {
    const memberNo = String(dto?.memberNo ?? '').trim();
    if (!/^\d+$/.test(memberNo)) throw new BadRequestException('Member number must be a number');

    let from: string;
    let to: string;
    if (dto.fromDate || dto.toDate) {
      if (!dto.fromDate || !dto.toDate) throw new BadRequestException('Give both From and To dates');
      const f = parseSafeDate(dto.fromDate);
      const t = parseSafeDate(dto.toDate);
      if (!f || !t || Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) throw new BadRequestException('From and To must be valid dates');
      if (f.getTime() > t.getTime()) throw new BadRequestException('From date cannot be after To date');
      const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      from = iso(f);
      to = iso(t);
    } else {
      const year = Number(dto.year);
      if (!Number.isInteger(year) || year < 1990 || year > 2100) throw new BadRequestException('Give a financial year or From and To dates');
      from = `${year - 1}-04-01`;
      to = `${year}-03-31`;
    }

    const members = await this.dataSource.query(
      `SELECT m.mbno AS member_no,
              REGEXP_REPLACE(TRIM(COALESCE(m.f_name, '') || ' ' || COALESCE(m.m_name, '') || ' ' || COALESCE(m.l_name, '')), '\\s+', ' ', 'g') AS member_name,
              m.pfno AS pf_no, d.name AS office_name
         FROM member_master m
         LEFT JOIN division_master d ON m.officeno = d.officeno AND m.wingno = d.wingno
        WHERE m.mbno = $1::numeric LIMIT 1`,
      [memberNo],
    );
    if (!Array.isArray(members) || members.length === 0) return null;

    const sums = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(CASE WHEN l.acc_type = 'RLN' AND l.trans_type IN ('CR', 'R') AND LEFT(l.receipt_vchr_no, 1) = 'D' THEN l.trans_amt ELSE 0 END), 0) AS loan_repaid,
         COALESCE(SUM(CASE WHEN l.code IN (SELECT code FROM headmaster WHERE UPPER(TRIM(interest)) = 'RLN')
                           THEN CASE WHEN l.trans_type IN ('CR', 'R') THEN l.trans_amt WHEN l.trans_type IN ('DR', 'P') THEN -l.trans_amt ELSE 0 END
                           ELSE 0 END), 0) AS interest_paid
         FROM ledger l
        WHERE l.mbno = $1::numeric AND l.trans_date::date BETWEEN $2::date AND $3::date`,
      [memberNo, from, to],
    );

    const r = members[0];
    const s = Array.isArray(sums) ? sums[0] : undefined;
    const r2 = (v: any) => Math.round((Number(v) || 0) * 100) / 100;
    return {
      memberNo: String(Number(r.member_no)),
      memberName: r.member_name,
      pfNo: r.pf_no,
      officeName: r.office_name,
      fromDate: from,
      toDate: to,
      year: Number(to.slice(0, 4)),
      loanRepaid: r2(s?.loan_repaid),
      totalInterest: r2(s?.interest_paid),
    };
  }
}
