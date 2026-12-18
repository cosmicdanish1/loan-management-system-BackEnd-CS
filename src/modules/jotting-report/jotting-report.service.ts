import { Injectable, Logger } from '@nestjs/common';
import { logCaught } from '../../common/logging/log-caught';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

@Injectable()
export class JottingReportService {
  private readonly logger = new Logger(JottingReportService.name);

  constructor(
    @InjectDataSource()
    private dataSource: DataSource,
  ) {}

  async getHeadMasters() {
    try {
      const query = `
        SELECT 
          code,
          head_name as "headName",
          headtype,
          parent_code as "parentCode"
        FROM headmaster 
        WHERE code IS NOT NULL 
        AND head_name IS NOT NULL
        ORDER BY head_name
      `;
      
      const result = await this.dataSource.query(query);
      this.logger.debug('getHeadMasters returned ' + result.length + ' records');
      return result;
    } catch (error) {
      logCaught(this.logger, 'getHeadMasters failed', error);
      throw new Error(`Failed to fetch head masters: ${error.message}`);
    }
  }

  async getWingList() {
    try {
      const query = `
        SELECT 
          wingno as "wingNo",
          wname as "wingName"
        FROM wingmast 
        WHERE winstate = 1 
        AND wname IS NOT NULL
        ORDER BY wname
      `;
      
      const result = await this.dataSource.query(query);
      this.logger.debug('getWingList returned ' + result.length + ' records');
      return result.map((wing: any) => wing.wingName);
    } catch (error) {
      logCaught(this.logger, 'getWingList failed', error);
      throw new Error(`Failed to fetch wings: ${error.message}`);
    }
  }

  async getOfficeList() {
    try {
      const query = `
        SELECT DISTINCT 
          officeno as "officeNo"
        FROM member_master 
        WHERE officeno IS NOT NULL 
        ORDER BY officeno
      `;
      
      const result = await this.dataSource.query(query);
      this.logger.debug('getOfficeList returned ' + result.length + ' records');
      return result.map((office: any) => office.officeNo.toString());
    } catch (error) {
      logCaught(this.logger, 'getOfficeList failed', error);
      throw new Error(`Failed to fetch offices: ${error.message}`);
    }
  }

  /**
   * The legacy Jotting Report (Pr_JottingReport): for ONE account head, the balance of every member as on a date.
   * Balance = the member's opening balance on that head + the ledger movement up to the date, in the head's own direction
   * (I and L heads: opening + credit - debit; A and E heads: opening + debit - credit). Members whose balance is zero are
   * left out. The opening balance comes from where the legacy keeps it: the loan master for loan heads, the funds master
   * for share / FRS 1 / FRS 2 / compulsory deposit, none for every other head. Legacy receipt / payment rows (R / P)
   * count as credit / debit, as in the Day Book (ES-422).
   */
  async getJottingReport(params: {
    headCode: string;
    asOnDate: string;
    wingName?: string;
    wingNo?: string;
    officeName?: string;
    officeNo?: string;
    sortBy?: string;
  }) {
    try {
      const { headCode, asOnDate, wingName, wingNo, officeName, officeNo, sortBy = 'MBNO' } = params;

      const headRows = await this.dataSource.query(
        `SELECT UPPER(TRIM(COALESCE(headtype, ''))) AS "headType", UPPER(TRIM(COALESCE(pflag, ''))) AS pflag FROM headmaster WHERE code = $1 LIMIT 1`,
        [headCode],
      );
      const head = Array.isArray(headRows) ? headRows[0] : undefined;
      const headType: string = head?.headType ?? '';
      const first = String(headCode).trim().charAt(0).toUpperCase();
      // I and L heads are credit-normal, A and E heads debit-normal; any other first letter falls back to the head's pflag
      const debitNormal = first === 'A' || first === 'E' ? true : first === 'I' || first === 'L' ? false : head?.pflag === 'A' || head?.pflag === 'E';

      const LOAN_TYPES = ['RLN', 'ALN', 'MLN', 'ELN', 'EDL', 'SLN', 'FLN'];
      const FUND_COLUMNS: Record<string, string> = { SHR: 'shareopbal', MD: 'mdopbal', MD1: 'md1_opbal', MD2: 'md2_opbal', CD: 'cdopbal' };
      let openingSql: string;
      let retiredOut = false;
      if (LOAN_TYPES.includes(headType)) {
        openingSql = `SELECT mbno, SUM(COALESCE(openbalance, 0)) AS ob FROM loan_master WHERE loantype = '${headType}' GROUP BY mbno`;
      } else if (FUND_COLUMNS[headType]) {
        openingSql = `SELECT mbno, MAX(COALESCE(${FUND_COLUMNS[headType]}, 0)) AS ob FROM fundsmaster GROUP BY mbno`;
        retiredOut = headType !== 'SHR'; // the legacy leaves retired members out of the FRS and deposit heads, not the share head
      } else {
        openingSql = `SELECT mbno, 0 AS ob FROM member_master`;
      }

      const queryParams: any[] = [headCode, asOnDate];
      let where = '';
      if (retiredOut) where += ` AND COALESCE(UPPER(TRIM(mm.flg_retire)), 'N') = 'N'`;
      if (wingNo) { queryParams.push(wingNo); where += ` AND mm.wingno::text = $${queryParams.length}::text`; }
      if (wingName) { queryParams.push(wingName); where += ` AND wm.wname = $${queryParams.length}`; }
      if (officeNo) { queryParams.push(officeNo); where += ` AND mm.officeno::text = $${queryParams.length}::text`; }
      if (officeName) { queryParams.push(officeName); where += ` AND mm.officeno::text = $${queryParams.length}::text`; }

      const orderClause = sortBy === 'Name' ? 'ORDER BY "memberName", "memberNo"' : 'ORDER BY "memberNo"';
      const sign = debitNormal ? 'mv.dr - mv.cr' : 'mv.cr - mv.dr';

      const query = `
        SELECT * FROM (
          SELECT
            mm.mbno AS "memberNo",
            TRIM(CONCAT(COALESCE(mm.prefix, ''), ' ', COALESCE(mm.f_name, ''), ' ', COALESCE(mm.m_name, ''), ' ', COALESCE(mm.l_name, ''))) AS "memberName",
            mm.pfno AS "srNo",
            COALESCE(wm.wname, 'Unknown') AS "wing",
            COALESCE(mm.officeno::text, 'Unknown') AS "office",
            mm.cbsac AS "cbsAcNo",
            ROUND((op.ob + ${sign})::numeric, 2) AS "balance"
          FROM (${openingSql}) op
          JOIN member_master mm ON mm.mbno = op.mbno
          LEFT JOIN wingmast wm ON mm.wingno = wm.wingno
          LEFT JOIN LATERAL (
            SELECT
              COALESCE(SUM(CASE WHEN l.trans_type IN ('CR', 'R') THEN l.trans_amt::numeric ELSE 0 END), 0) AS cr,
              COALESCE(SUM(CASE WHEN l.trans_type IN ('DR', 'P') THEN l.trans_amt::numeric ELSE 0 END), 0) AS dr
            FROM ledger l
            WHERE l.mbno = mm.mbno AND l.code = $1 AND l.trans_date::date <= $2::date
          ) mv ON TRUE
          WHERE 1 = 1 ${where}
        ) t
        WHERE t."balance" <> 0
        ${orderClause}
      `;

      return await this.dataSource.query(query, queryParams);
    } catch (error) {
      logCaught(this.logger, 'getJottingReport failed', error);
      throw new Error(`Failed to generate jotting report: ${error.message}`);
    }
  }
}
