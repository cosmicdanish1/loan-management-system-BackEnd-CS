import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface ConsistencyCheckResult {
  checkName: string;
  status: 'PASS' | 'FAIL' | 'WARNING';
  message: string;
  affectedRecords: number;
  details?: any[];
  fixAvailable: boolean;
}

export interface DataConsistencyReport {
  overallStatus: 'HEALTHY' | 'ISSUES_FOUND' | 'CRITICAL_ISSUES';
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  warningChecks: number;
  checks: ConsistencyCheckResult[];
  generatedAt: Date;
  recommendations: string[];
}

export interface OrphanedRecordsCheck {
  orphanedLoans: any[];
  orphanedDeposits: any[];
  orphanedPayments: any[];
  orphanedTransactions: any[];
}

export interface BalanceDiscrepancy {
  memberId: number;
  memberName: string;
  accountType: string;
  accountId: number;
  calculatedBalance: number;
  recordedBalance: number;
  discrepancy: number;
  lastTransaction: Date;
}

const SAMPLE = 20;

interface LedgerMemberSummary { mbno: string | null; n: string; dr: string; cr: string; net: string; nonpos: string }
// ledger amounts arrive in ten-thousandths (see ledgerSummary)
const fromTenThousandths = (v: unknown) => (Number(v) || 0) / 10000;
const round2 = (x: number) => Math.round(x * 100) / 100;

// How many of the nine checks run at once (see buildConsistencyReport).
const CHECK_CONCURRENCY = 4;

/**
 * Read-only data checks on the tables the society actually works in: member_master, member_balances,
 * loan_master and ledger (ES-427). They used to run on the empty ORM tables, so the answer was always HEALTHY.
 * Nothing here changes data. "fixAvailable" is false everywhere: the automatic correction tools are switched off
 * (see DataCorrectionService) because a wrong automatic fix on real accounts is worse than a reported problem.
 */
@Injectable()
export class DataConsistencyService {
  private readonly logger = new Logger(DataConsistencyService.name);

  constructor(private dataSource: DataSource) { }

  private inflight?: Promise<DataConsistencyReport>;

  /**
   * One run at a time. The report reads the whole ledger (about 25 queries); when several callers ask at once (a test
   * loop, two browser tabs, health status + diagnostics) they all wait for the same run and get the same report
   * instead of each starting their own. 66 parallel runs used up the whole connection pool and made the server slow
   * for everyone, which also looked like "database down" to the alerts.
   */
  runConsistencyChecks(): Promise<DataConsistencyReport> {
    if (!this.inflight) {
      this.inflight = this.buildConsistencyReport().finally(() => { this.inflight = undefined; });
    }
    return this.inflight;
  }

  private summary?: Promise<LedgerMemberSummary[]>;

  /**
   * ES-773: the ledger has about 1.6 million rows, and four checks used to read all of it on their own (debit/credit
   * totals, rows posted to a missing member, the L1004 balance, zero or negative amounts). This reads it ONCE per report,
   * grouped by member (about 7,000 rows), and those four checks work from the result. Amounts are summed as whole
   * ten-thousandths (bigint; trans_amt has 4 decimals), which is exact and about twice as fast as summing numerics.
   */
  private ledgerSummary(): Promise<LedgerMemberSummary[]> {
    if (!this.summary) {
      this.summary = this.dataSource.query(
        `SELECT mbno::text AS mbno, count(*) AS n,
                SUM(CASE WHEN trans_type IN ('DR', 'P') THEN (trans_amt * 10000)::bigint ELSE 0 END) AS dr,
                SUM(CASE WHEN trans_type IN ('CR', 'R') THEN (trans_amt * 10000)::bigint ELSE 0 END) AS cr,
                SUM(CASE WHEN code = 'L1004' THEN CASE WHEN trans_type IN ('CR', 'R') THEN (trans_amt * 10000)::bigint WHEN trans_type IN ('DR', 'P') THEN -(trans_amt * 10000)::bigint ELSE 0 END ELSE 0 END) AS net,
                count(*) FILTER (WHERE trans_amt <= 0) AS nonpos
           FROM ledger GROUP BY mbno`);
    }
    return this.summary;
  }

  private async buildConsistencyReport(): Promise<DataConsistencyReport> {
    this.logger.log('Starting data consistency checks');
    this.summary = undefined;
    // The nine checks are independent, so a few run side by side (the report was about 4.5 s one after another).
    // Only CHECK_CONCURRENCY at a time, so one report can never take the whole connection pool; the order of the
    // result list stays the same.
    const runners: Array<() => Promise<ConsistencyCheckResult>> = [
      () => this.checkOrphanedRecords(),
      () => this.checkBalanceConsistency(),
      () => this.checkRdCdBalanceDrift(),
      () => this.checkDuplicateRecords(),
      () => this.checkDataIntegrity(),
      () => this.checkBusinessRuleViolations(),
      () => this.checkReferentialIntegrity(),
      () => this.checkDateConsistency(),
      () => this.checkNumericalConsistency(),
    ];
    const checks: ConsistencyCheckResult[] = new Array(runners.length);
    let next = 0;
    const worker = async () => {
      while (next < runners.length) {
        const i = next++;
        checks[i] = await runners[i]();
      }
    };
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, runners.length) }, worker));

    const passedChecks = checks.filter(c => c.status === 'PASS').length;
    const failedChecks = checks.filter(c => c.status === 'FAIL').length;
    const warningChecks = checks.filter(c => c.status === 'WARNING').length;
    const overallStatus: DataConsistencyReport['overallStatus'] =
      failedChecks > 0 ? 'CRITICAL_ISSUES' : warningChecks > 0 ? 'ISSUES_FOUND' : 'HEALTHY';

    return {
      overallStatus,
      totalChecks: checks.length,
      passedChecks,
      failedChecks,
      warningChecks,
      checks,
      generatedAt: new Date(),
      recommendations: this.generateRecommendations(checks),
    };
  }

  /** Runs the queries of one check and turns their row counts into a result; a failing query is a FAIL, never a silent PASS. */
  private async runCheck(
    checkName: string,
    issueStatus: 'FAIL' | 'WARNING',
    parts: Array<{ label: string; countSql: string; sampleSql: string } | { label: string; allSql: string | (() => Promise<any[]>); countBy?: string }>,
    passMessage: string,
  ): Promise<ConsistencyCheckResult> {
    try {
      const details: any[] = [];
      let total = 0;
      const found: string[] = [];
      for (const p of parts) {
        if ('allSql' in p) {
          // ES-773: one query returns every problem row (a few hundred at most), so the big table is read once, not twice
          const rows: any[] = typeof p.allSql === 'function' ? await p.allSql() : await this.dataSource.query(p.allSql);
          const count: number = (rows as any).total ?? (p.countBy ? rows.reduce((a, r) => a + (Number(r[p.countBy as string]) || 0), 0) : rows.length);
          if (count > 0) {
            total += count;
            found.push(`${count} ${p.label}`);
            details.push({ issue: p.label, count, sample: rows.slice(0, SAMPLE) });
          }
          continue;
        }
        const count = Number((await this.dataSource.query(p.countSql))[0]?.n) || 0;
        if (count > 0) {
          total += count;
          found.push(`${count} ${p.label}`);
          const sample = await this.dataSource.query(p.sampleSql);
          details.push({ issue: p.label, count, sample });
        }
      }
      return {
        checkName,
        status: total > 0 ? issueStatus : 'PASS',
        message: total > 0 ? `Found ${found.join('; ')}` : passMessage,
        affectedRecords: total,
        details: total > 0 ? details : undefined,
        fixAvailable: false,
      };
    } catch (error: any) {
      this.logger.error(`${checkName} failed: ${error.message}`);
      return { checkName, status: 'FAIL', message: 'This check could not be run. See the server log.', affectedRecords: 0, fixAvailable: false };
    }
  }

  async checkOrphanedRecords(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Orphaned Records Check', 'WARNING', [
      {
        label: 'loans whose member does not exist',
        countSql: `SELECT count(*) AS n FROM loan_master l WHERE NOT EXISTS (SELECT 1 FROM member_master m WHERE m.mbno::text = l.mbno::text)`,
        sampleSql: `SELECT l.mbno::text AS member_no, l.loancaseno::text AS loan_case_no, l.loantype FROM loan_master l WHERE NOT EXISTS (SELECT 1 FROM member_master m WHERE m.mbno::text = l.mbno::text) ORDER BY l.loancaseno LIMIT ${SAMPLE}`,
      },
      {
        label: 'member balance rows whose member does not exist',
        countSql: `SELECT count(*) AS n FROM member_balances b WHERE b.mbno IS NULL OR NOT EXISTS (SELECT 1 FROM member_master m WHERE m.mbno::text = b.mbno::text)`,
        sampleSql: `SELECT b.mbno::text AS member_no, b.member_name FROM member_balances b WHERE b.mbno IS NULL OR NOT EXISTS (SELECT 1 FROM member_master m WHERE m.mbno::text = b.mbno::text) LIMIT ${SAMPLE}`,
      },
      {
        label: 'ledger rows posted to a member that does not exist',
        // ES-773: group the ledger by member first (about 7,000 members) and look each member up once, instead of one
        // member lookup for each of the 1.6 million ledger rows (3.7 s -> 0.45 s).
        allSql: async () => {
          const members = new Set<number>((await this.dataSource.query(`SELECT mbno::text AS mbno FROM member_master`)).map((r: any) => Number(r.mbno)));
          return (await this.ledgerSummary())
            .filter(r => r.mbno !== null && Number(r.mbno) > 0 && !members.has(Number(r.mbno)))
            .map(r => ({ member_no: r.mbno, rows: Number(r.n) || 0 }))
            .sort((a, b) => b.rows - a.rows);
        },
        countBy: 'rows',
      },
    ], 'No loans, balances or postings point to a missing member');
  }

  /** Books must balance: total debits equal total credits across the whole ledger. */
  async checkBalanceConsistency(): Promise<ConsistencyCheckResult> {
    try {
      const rows = await this.ledgerSummary();
      const dr = round2(rows.reduce((a, r) => a + fromTenThousandths(r.dr), 0)), cr = round2(rows.reduce((a, r) => a + fromTenThousandths(r.cr), 0));
      const diff = Math.round((dr - cr) * 100) / 100;
      return {
        checkName: 'Balance Consistency Check',
        status: diff === 0 ? 'PASS' : 'WARNING',
        message: diff === 0
          ? 'Total debits equal total credits in the ledger'
          : `Ledger debits and credits differ by ${Math.abs(diff).toLocaleString('en-IN')} (${diff > 0 ? 'debits higher' : 'credits higher'})`,
        affectedRecords: diff === 0 ? 0 : 1,
        details: diff === 0 ? undefined : [{ totalDebits: dr, totalCredits: cr, difference: diff }],
        fixAvailable: false,
      };
    } catch (error: any) {
      this.logger.error(`Balance consistency check failed: ${error.message}`);
      return { checkName: 'Balance Consistency Check', status: 'FAIL', message: 'This check could not be run. See the server log.', affectedRecords: 0, fixAvailable: false };
    }
  }

  /**
   * RD and CD are one deposit (head L1004). The stored balance member_balances.compulsory_deposit must equal the member's
   * opening balance (fundsmaster.cdopbal) plus the net L1004 ledger (credits minus debits). A difference means a posting
   * reached the ledger without reaching the stored balance (or the other way round), or the balance was never derived.
   */
  async checkRdCdBalanceDrift(): Promise<ConsistencyCheckResult> {
    return this.runCheck('RD / CD Balance Check', 'WARNING', [
      {
        label: 'members whose RD/CD balance is not opening balance plus the L1004 ledger',
        // ES-773: the L1004 net per member comes from the shared one-pass ledger summary; opening balances and stored
        // balances are small tables (about 7,000 rows each) and are matched here.
        allSql: async () => {
          const net = new Map<number, number>();
          for (const r of await this.ledgerSummary()) if (r.mbno !== null) net.set(Number(r.mbno), fromTenThousandths(r.net));
          const open = new Map<number, number>();
          for (const f of await this.dataSource.query(`SELECT mbno::text AS mbno, cdopbal FROM fundsmaster`)) {
            if (!open.has(Number(f.mbno))) open.set(Number(f.mbno), Number(f.cdopbal) || 0);
          }
          const out: any[] = [];
          for (const b of await this.dataSource.query(`SELECT mbno::text AS mbno, compulsory_deposit FROM member_balances ORDER BY mbno`)) {
            const key = Number(b.mbno);
            const expected = round2((open.get(key) ?? 0) + (net.get(key) ?? 0));
            if (round2(Number(b.compulsory_deposit) || 0) !== expected) {
              out.push({ member_no: b.mbno, stored_balance: b.compulsory_deposit, opening_plus_ledger: expected });
            }
          }
          return out;
        },
      },
    ], 'Every member\'s RD/CD balance equals the opening balance plus the L1004 ledger');
  }

  async checkDuplicateRecords(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Duplicate Records Check', 'WARNING', [
      {
        label: 'member numbers used more than once',
        countSql: `SELECT count(*) AS n FROM (SELECT mbno FROM member_master GROUP BY mbno HAVING count(*) > 1) x`,
        sampleSql: `SELECT mbno::text AS member_no, count(*) AS rows FROM member_master GROUP BY mbno HAVING count(*) > 1 ORDER BY mbno LIMIT ${SAMPLE}`,
      },
      {
        label: 'loans repeated for the same member, case number and type',
        countSql: `SELECT count(*) AS n FROM (SELECT 1 FROM loan_master GROUP BY mbno, loancaseno, loantype HAVING count(*) > 1) x`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, loantype, count(*) AS rows FROM loan_master GROUP BY mbno, loancaseno, loantype HAVING count(*) > 1 ORDER BY loancaseno LIMIT ${SAMPLE}`,
      },
      {
        label: 'member balance rows repeated for one member',
        countSql: `SELECT count(*) AS n FROM (SELECT mbno FROM member_balances WHERE mbno IS NOT NULL GROUP BY mbno HAVING count(*) > 1) x`,
        sampleSql: `SELECT mbno::text AS member_no, count(*) AS rows FROM member_balances WHERE mbno IS NOT NULL GROUP BY mbno HAVING count(*) > 1 ORDER BY mbno LIMIT ${SAMPLE}`,
      },
    ], 'No repeated members, loans or balance rows');
  }

  async checkDataIntegrity(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Data Integrity Check', 'FAIL', [
      {
        label: 'members without a name',
        countSql: `SELECT count(*) AS n FROM member_master WHERE COALESCE(TRIM(f_name), '') = ''`,
        sampleSql: `SELECT mbno::text AS member_no FROM member_master WHERE COALESCE(TRIM(f_name), '') = '' ORDER BY mbno LIMIT ${SAMPLE}`,
      },
      {
        label: 'open loans with a loan amount of zero or less',
        countSql: `SELECT count(*) AS n FROM loan_master WHERE CAST(balance AS numeric) > 0 AND COALESCE(CAST(loan_amt AS numeric), 0) <= 0`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, loan_amt FROM loan_master WHERE CAST(balance AS numeric) > 0 AND COALESCE(CAST(loan_amt AS numeric), 0) <= 0 ORDER BY loancaseno LIMIT ${SAMPLE}`,
      },
      {
        label: 'loans whose balance is more than the loan amount',
        countSql: `SELECT count(*) AS n FROM loan_master WHERE CAST(balance AS numeric) > CAST(loan_amt AS numeric)`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, loan_amt, balance FROM loan_master WHERE CAST(balance AS numeric) > CAST(loan_amt AS numeric) ORDER BY loancaseno LIMIT ${SAMPLE}`,
      },
    ], 'Members and loans have the details they need');
  }

  async checkBusinessRuleViolations(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Business Rule Violations Check', 'WARNING', [
      {
        label: 'loans disbursed on a future date',
        countSql: `SELECT count(*) AS n FROM loan_master WHERE payment_date > CURRENT_DATE + 1`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, payment_date FROM loan_master WHERE payment_date > CURRENT_DATE + 1 ORDER BY payment_date DESC LIMIT ${SAMPLE}`,
      },
      {
        label: 'loans with an installment amount but no installment count',
        countSql: `SELECT count(*) AS n FROM loan_master WHERE CAST(balance AS numeric) > 0 AND CAST(instal_amt AS numeric) > 0 AND COALESCE(no_of_instal, 0) <= 0`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, instal_amt, no_of_instal FROM loan_master WHERE CAST(balance AS numeric) > 0 AND CAST(instal_amt AS numeric) > 0 AND COALESCE(no_of_instal, 0) <= 0 ORDER BY loancaseno LIMIT ${SAMPLE}`,
      },
    ], 'No loan breaks a basic business rule');
  }

  async checkReferentialIntegrity(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Referential Integrity Check', 'WARNING', [
      {
        label: 'loans with a balance for an inactive member',
        countSql: `SELECT count(*) AS n FROM loan_master l JOIN member_master m ON m.mbno::text = l.mbno::text WHERE m.isactive = 'N' AND CAST(l.balance AS numeric) > 0`,
        sampleSql: `SELECT l.mbno::text AS member_no, l.loancaseno::text AS loan_case_no, l.balance FROM loan_master l JOIN member_master m ON m.mbno::text = l.mbno::text WHERE m.isactive = 'N' AND CAST(l.balance AS numeric) > 0 ORDER BY l.loancaseno LIMIT ${SAMPLE}`,
      },
    ], 'No loan is left open for an inactive member');
  }

  async checkDateConsistency(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Date Consistency Check', 'WARNING', [
      {
        label: 'ledger rows dated in the future',
        countSql: `SELECT count(*) AS n FROM ledger WHERE trans_date > CURRENT_DATE + 1`,
        sampleSql: `SELECT trans_no::text AS trans_no, trans_date, trans_type, trans_amt, mbno::text AS member_no FROM ledger WHERE trans_date > CURRENT_DATE + 1 ORDER BY trans_date DESC LIMIT ${SAMPLE}`,
      },
      {
        label: 'ledger rows dated before 1990',
        countSql: `SELECT count(*) AS n FROM ledger WHERE trans_date < DATE '1990-01-01'`,
        sampleSql: `SELECT trans_no::text AS trans_no, trans_date, trans_type, trans_amt FROM ledger WHERE trans_date < DATE '1990-01-01' ORDER BY trans_date LIMIT ${SAMPLE}`,
      },
    ], 'All ledger dates are sensible');
  }

  async checkNumericalConsistency(): Promise<ConsistencyCheckResult> {
    return this.runCheck('Numerical Consistency Check', 'FAIL', [
      {
        label: 'ledger rows with an amount of zero or less',
        allSql: async () => {
          const count = (await this.ledgerSummary()).reduce((a, r) => a + (Number(r.nonpos) || 0), 0);
          if (count === 0) return [];
          const sample = await this.dataSource.query(`SELECT trans_no::text AS trans_no, trans_date, trans_type, trans_amt, mbno::text AS member_no, narration FROM ledger WHERE trans_amt <= 0 ORDER BY trans_date DESC LIMIT ${SAMPLE}`);
          return Object.assign(sample, { total: count });
        },
      },
      {
        label: 'loans with a negative balance',
        countSql: `SELECT count(*) AS n FROM loan_master WHERE CAST(balance AS numeric) < 0`,
        sampleSql: `SELECT mbno::text AS member_no, loancaseno::text AS loan_case_no, balance FROM loan_master WHERE CAST(balance AS numeric) < 0 ORDER BY loancaseno LIMIT ${SAMPLE}`,
      },
      {
        label: 'members with a negative share or deposit balance',
        countSql: `SELECT count(*) AS n FROM member_balances WHERE shares < 0 OR compulsory_deposit < 0 OR rd_amt < 0`,
        sampleSql: `SELECT mbno::text AS member_no, shares, compulsory_deposit, rd_amt FROM member_balances WHERE shares < 0 OR compulsory_deposit < 0 OR rd_amt < 0 ORDER BY mbno LIMIT ${SAMPLE}`,
      },
    ], 'No amount is zero or negative where it should not be');
  }

  private generateRecommendations(checks: ConsistencyCheckResult[]): string[] {
    const recommendations: string[] = [];
    const failed = checks.filter(c => c.status === 'FAIL');
    const warnings = checks.filter(c => c.status === 'WARNING');
    if (failed.length > 0) {
      recommendations.push('Review the failed checks first: they point at wrong amounts or missing details');
      recommendations.push('Take a database backup before correcting any record by hand');
    }
    if (warnings.length > 0) recommendations.push('Review the warnings and decide which need a correction');
    if (checks.some(c => c.checkName.includes('Balance') && c.status !== 'PASS')) {
      recommendations.push('Find the entry that keeps debits and credits apart (Day Book / Ledger reports by date)');
    }
    if (failed.length === 0 && warnings.length === 0) recommendations.push('Data looks consistent - keep checking regularly');
    return recommendations;
  }
}
