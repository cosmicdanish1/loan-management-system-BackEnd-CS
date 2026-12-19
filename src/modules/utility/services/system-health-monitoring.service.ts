import {
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Member } from '../../member/entities/member.entity';
import { LoanAccount } from '../../loan/entities/loan-account.entity';
import { FixedDeposit } from '../../deposit/entities/fixed-deposit.entity';
import { Transaction } from '../../transaction/entities/transaction.entity';
import { DataConsistencyService, DataConsistencyReport } from './data-consistency.service';
import * as os from 'os';
import { getWorkingDateText } from '../../shared/utils/posting-date';
import * as v8 from 'v8';
import * as fs from 'fs';
import * as path from 'path';
import { runAsJob } from '../../../common/logging/job-context';
import { LessThan } from 'typeorm';

export interface SystemHealthMetrics {
  database: DatabaseHealthMetrics;
  application: ApplicationHealthMetrics;
  system: SystemResourceMetrics;
  business: BusinessHealthMetrics;
  overall: OverallHealthStatus;
  timestamp: Date;
}

export interface DatabaseHealthMetrics {
  connectionStatus: 'HEALTHY' | 'WARNING' | 'CRITICAL';
  connectionCount: number | null;
  queryPerformance: {
    averageResponseTime: number;
    slowQueries: number;
  };
  dataIntegrity: {
    status: 'HEALTHY' | 'ISSUES_FOUND' | 'CRITICAL_ISSUES';
    lastChecked: Date;
    issuesCount: number;
  };
  storage: {
    totalSize: number | null;
    usedSize: number | null;
    freeSpace: number | null;
    growthRate: number | null; // null = not measured
  };
}

export interface ApplicationHealthMetrics {
  uptime: number;
  memoryUsage: {
    used: number;
    total: number;
    percentage: number;
  };
  cpuUsage: number;
  activeUsers: number | null; // null = not measured
  errorRate: number;
  responseTime: number;
  cacheHitRate: number | null; // null = not measured
}

export interface SystemResourceMetrics {
  cpu: {
    usage: number | null;
    loadAverage: number[];
    cores: number;
  };
  memory: {
    total: number;
    used: number;
    free: number;
    percentage: number;
  };
  disk: {
    total: number | null;
    used: number | null;
    free: number | null;
    percentage: number | null;
  };
  network: {
    bytesReceived: number | null; // null = not measured
    bytesSent: number | null;
    connectionsActive: number | null;
  };
}

export interface BusinessHealthMetrics {
  totalMembers: number;
  activeLoans: number;
  totalLoanAmount: number;
  activeDeposits: number;
  totalDepositAmount: number;
  dailyTransactions: number;
  defaulterCount: number;
  systemUtilization: number;
}

export interface OverallHealthStatus {
  status: 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'DOWN';
  score: number; // 0-100
  criticalIssues: string[];
  warnings: string[];
  recommendations: string[];
}

export interface HealthAlert {
  id: string;
  type: 'CRITICAL' | 'WARNING' | 'INFO';
  component: string;
  message: string;
  timestamp: Date;
  resolved: boolean;
  resolvedAt?: Date;
}

export interface PerformanceMetrics {
  endpoint: string;
  method: string;
  averageResponseTime: number;
  requestCount: number;
  errorCount: number;
  lastAccessed: Date;
}

@Injectable()
export class SystemHealthMonitoringService {
  private readonly logger = new Logger(SystemHealthMonitoringService.name);
  private healthHistory: SystemHealthMetrics[] = [];
  private activeAlerts: HealthAlert[] = [];
  private performanceMetrics: Map<string, PerformanceMetrics> = new Map();
  private startTime: Date = new Date();
  // The data-consistency report is ~25 queries over the whole ledger (about 2 s). Health status only needs its summary,
  // so one report is shared for a few minutes; concurrent callers wait on the same run instead of each starting one.
  private static readonly CONSISTENCY_TTL_MS = 60 * 60 * 1000;
  private consistencyCache?: { report: DataConsistencyReport; at: number };
  private consistencyInflight?: Promise<DataConsistencyReport>;

  constructor(
    private dataConsistencyService: DataConsistencyService,
    private dataSource: DataSource,
  ) {
    // Start periodic health monitoring
    this.startPeriodicMonitoring();
  }

  /**
   * Get current system health status
   */
  async getCurrentHealthStatus(options: { consistency?: DataConsistencyReport; forceFresh?: boolean } = {}): Promise<SystemHealthMetrics> {
    this.logger.log('Collecting system health metrics');

    const [
      databaseHealth,
      applicationHealth,
      systemHealth,
      businessHealth,
    ] = await Promise.all([
      this.getDatabaseHealthMetrics(options),
      this.getApplicationHealthMetrics(),
      this.getSystemResourceMetrics(),
      this.getBusinessHealthMetrics(),
    ]);

    const overallHealth = this.calculateOverallHealth(
      databaseHealth,
      applicationHealth,
      systemHealth,
      businessHealth,
    );

    const healthMetrics: SystemHealthMetrics = {
      database: databaseHealth,
      application: applicationHealth,
      system: systemHealth,
      business: businessHealth,
      overall: overallHealth,
      timestamp: new Date(),
    };

    // Store in history (keep last 100 entries)
    this.healthHistory.push(healthMetrics);
    if (this.healthHistory.length > 100) {
      this.healthHistory.shift();
    }

    // Check for alerts
    await this.checkForAlerts(healthMetrics);

    return healthMetrics;
  }

  /**
   * Get health history for trend analysis
   */
  getHealthHistory(hours: number = 24): SystemHealthMetrics[] {
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
    return this.healthHistory.filter(h => h.timestamp >= cutoffTime);
  }

  /**
   * Get active alerts
   */
  getActiveAlerts(): HealthAlert[] {
    return this.activeAlerts.filter(alert => !alert.resolved);
  }

  /**
   * Get all alerts (including resolved)
   */
  getAllAlerts(hours: number = 24): HealthAlert[] {
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
    return this.activeAlerts.filter(alert => alert.timestamp >= cutoffTime);
  }

  /**
   * Resolve an alert
   */
  resolveAlert(alertId: string): boolean {
    const alert = this.activeAlerts.find(a => a.id === alertId);
    if (alert && !alert.resolved) {
      alert.resolved = true;
      alert.resolvedAt = new Date();
      return true;
    }
    return false;
  }

  /**
   * Get performance metrics
   */
  getPerformanceMetrics(): PerformanceMetrics[] {
    return Array.from(this.performanceMetrics.values());
  }

  /**
   * Record API performance
   */
  recordApiPerformance(
    endpoint: string,
    method: string,
    responseTime: number,
    isError: boolean = false,
  ): void {
    const key = `${method}:${endpoint}`;
    const existing = this.performanceMetrics.get(key);

    if (existing) {
      // Update existing metrics
      const totalRequests = existing.requestCount + 1;
      existing.averageResponseTime =
        (existing.averageResponseTime * existing.requestCount + responseTime) / totalRequests;
      existing.requestCount = totalRequests;
      existing.errorCount += isError ? 1 : 0;
      existing.lastAccessed = new Date();
    } else {
      // Create new metrics
      this.performanceMetrics.set(key, {
        endpoint,
        method,
        averageResponseTime: responseTime,
        requestCount: 1,
        errorCount: isError ? 1 : 0,
        lastAccessed: new Date(),
      });
    }
  }

  /**
   * Run system diagnostics
   */
  async runSystemDiagnostics(): Promise<{
    healthStatus: SystemHealthMetrics;
    consistencyReport: any;
    recommendations: string[];
  }> {
    this.logger.log('Running comprehensive system diagnostics');

    // Diagnostics is the "check everything now" call: run the consistency report once, fresh, and reuse it for the
    // health status. (It used to run twice in parallel, once here and once inside the health status.)
    const consistencyReport = await this.getConsistencyReport(true);
    const healthStatus = await this.getCurrentHealthStatus({ consistency: consistencyReport });

    const recommendations = this.generateSystemRecommendations(healthStatus, consistencyReport);

    return {
      healthStatus,
      consistencyReport,
      recommendations,
    };
  }

  private getConsistencyReport(forceFresh = false): Promise<DataConsistencyReport> {
    const cached = this.consistencyCache;
    if (!forceFresh && cached && Date.now() - cached.at < SystemHealthMonitoringService.CONSISTENCY_TTL_MS) {
      return Promise.resolve(cached.report);
    }
    if (this.consistencyInflight) return this.consistencyInflight;
    this.consistencyInflight = this.dataConsistencyService.runConsistencyChecks()
      .then(report => {
        this.consistencyCache = { report, at: Date.now() };
        return report;
      })
      .finally(() => { this.consistencyInflight = undefined; });
    return this.consistencyInflight;
  }

  private async getDatabaseHealthMetrics(options: { consistency?: DataConsistencyReport; forceFresh?: boolean } = {}): Promise<DatabaseHealthMetrics> {
    try {
      const startTime = Date.now();

      // Test database connection
      await this.dataSource.query('SELECT 1');
      const responseTime = Date.now() - startTime;

      // Get connection pool info
      // ES-991: real figures from Postgres; null when the database does not answer
      const stats = await this.dataSource.query(
        `SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS conns,
                pg_database_size(current_database()) AS size,
                (SELECT CASE WHEN blks_hit + blks_read > 0 THEN blks_hit * 100.0 / (blks_hit + blks_read) END FROM pg_stat_database WHERE datname = current_database()) AS cache_hit`,
      ).catch(() => []);
      const connectionCount = stats[0] ? Number(stats[0].conns) : null;
      const dbSize = stats[0] ? Number(stats[0].size) : null;
      this.lastCacheHitRate = stats[0]?.cache_hit != null ? Number(stats[0].cache_hit) : null;
      const diskNow = this.readDisk();

      // Run quick data integrity check
      const integrityCheck = options.consistency ?? await this.getConsistencyReport(options.forceFresh);

      let integrityStatus: 'HEALTHY' | 'ISSUES_FOUND' | 'CRITICAL_ISSUES' = 'HEALTHY';
      if (integrityCheck.overallStatus === 'CRITICAL_ISSUES') {
        integrityStatus = 'CRITICAL_ISSUES';
      } else if (integrityCheck.overallStatus === 'ISSUES_FOUND') {
        integrityStatus = 'ISSUES_FOUND';
      }

      // Get database size (simplified)
      const tableCount = await this.dataSource.query(
        "SELECT COUNT(*) as count FROM information_schema.tables WHERE table_schema = 'public'"
      );

      return {
        connectionStatus: responseTime < 1000 ? 'HEALTHY' : responseTime < 5000 ? 'WARNING' : 'CRITICAL',
        connectionCount,
        queryPerformance: {
          averageResponseTime: responseTime,
          slowQueries: responseTime > 1000 ? 1 : 0,
        },
        dataIntegrity: {
          status: integrityStatus,
          lastChecked: integrityCheck.generatedAt ?? new Date(),
          issuesCount: integrityCheck.failedChecks + integrityCheck.warningChecks,
        },
        storage: {
          totalSize: diskNow.total,
          usedSize: dbSize,
          freeSpace: diskNow.free,
          growthRate: null,
        },
      };
    } catch (error) {
      this.logger.error('Database health check failed', error.stack);
      return {
        connectionStatus: 'CRITICAL',
        connectionCount: null,
        queryPerformance: {
          averageResponseTime: 0,
          slowQueries: 0,
        },
        dataIntegrity: {
          status: 'CRITICAL_ISSUES',
          lastChecked: new Date(),
          issuesCount: 1,
        },
        storage: {
          totalSize: null,
          usedSize: null,
          freeSpace: null,
          growthRate: null,
        },
      };
    }
  }

  private async getApplicationHealthMetrics(): Promise<ApplicationHealthMetrics> {
    const memUsage = process.memoryUsage();
    const uptime = Date.now() - this.startTime.getTime();

    // Calculate error rate from performance metrics
    const allMetrics = Array.from(this.performanceMetrics.values());
    const totalRequests = allMetrics.reduce((sum, m) => sum + m.requestCount, 0);
    const totalErrors = allMetrics.reduce((sum, m) => sum + m.errorCount, 0);
    const errorRate = totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;

    // Calculate average response time
    const avgResponseTime = allMetrics.length > 0
      ? allMetrics.reduce((sum, m) => sum + m.averageResponseTime, 0) / allMetrics.length
      : 0;

    return {
      uptime,
      memoryUsage: {
        used: memUsage.heapUsed,
        total: memUsage.heapTotal,
        // ES-991: heapTotal is the heap V8 has committed so far (grows on demand), so heapUsed/heapTotal sits at 85-95 %
        // on any healthy Node process. The real ceiling is heap_size_limit.
        percentage: (memUsage.heapUsed / (v8.getHeapStatistics().heap_size_limit || memUsage.heapTotal)) * 100,
      },
      cpuUsage: process.cpuUsage().user / 1000000, // Convert to seconds
      activeUsers: null, // not measured: there is no session tracking
      errorRate,
      responseTime: avgResponseTime,
      cacheHitRate: this.lastCacheHitRate, // Postgres buffer-cache hit rate from the last database check; null until measured
    };
  }

  private lastCacheHitRate: number | null = null;
  private lastCpuSample: { idle: number; total: number } | null = null;

  /** ES-991: whole-machine CPU use between two health checks (null on the first one, nothing to compare with yet). */
  private readCpuUsage(): number | null {
    let idle = 0, total = 0;
    for (const c of os.cpus()) {
      const t = c.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    const prev = this.lastCpuSample;
    this.lastCpuSample = { idle, total };
    if (!prev || total <= prev.total) return null;
    return Math.round((1 - (idle - prev.idle) / (total - prev.total)) * 1000) / 10;
  }

  /** ES-991: disk the application runs on (null when the platform cannot say). */
  private readDisk(): { total: number | null; used: number | null; free: number | null; percentage: number | null } {
    try {
      const s: any = (fs as any).statfsSync(process.cwd());
      const total = Number(s.blocks) * Number(s.bsize);
      const free = Number(s.bavail) * Number(s.bsize);
      if (!Number.isFinite(total) || total <= 0) throw new Error('no size');
      return { total, used: total - free, free, percentage: ((total - free) / total) * 100 };
    } catch {
      return { total: null, used: null, free: null, percentage: null };
    }
  }

  private getSystemResourceMetrics(): SystemResourceMetrics {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    return {
      cpu: {
        usage: this.readCpuUsage(),
        loadAverage: os.loadavg(),
        cores: os.cpus().length,
      },
      memory: {
        total: totalMem,
        used: usedMem,
        free: freeMem,
        percentage: (usedMem / totalMem) * 100,
      },
      disk: this.readDisk(),
      network: {
        bytesReceived: null, // not measured
        bytesSent: null,
        connectionsActive: null,
      },
    };
  }

  private async getBusinessHealthMetrics(): Promise<BusinessHealthMetrics> {
    try {
      // ES-991: "today" is the Day-End working date (the server clock when Day-End was never set up)
      const workingDay = await getWorkingDateText(this.dataSource);
      const asOn = workingDay || null;
      // The society's real data is in member_master / loan_master / fdmaster / ledger / demand_master. The ORM tables
      // this used to count (members, loan_accounts, transactions) are empty or demo tables (ES-427).
      const rows = await this.dataSource.query(`
        SELECT
          (SELECT count(*) FROM member_master WHERE isactive = 'Y') AS total_members,
          (SELECT count(*) FROM loan_master WHERE COALESCE(CAST(balance AS numeric), 0) > 0) AS active_loans,
          (SELECT COALESCE(SUM(CAST(balance AS numeric)), 0) FROM loan_master WHERE COALESCE(CAST(balance AS numeric), 0) > 0) AS total_loan_amount,
          (SELECT count(*) FROM fdmaster WHERE COALESCE(status, '') <> 'C') AS active_deposits,
          (SELECT COALESCE(SUM(fdamount), 0) FROM fdmaster WHERE COALESCE(status, '') <> 'C') AS total_deposit_amount,
          (SELECT count(DISTINCT NULLIF(receipt_vchr_no, '')) FROM ledger WHERE trans_date::date = COALESCE($1::date, CURRENT_DATE)) AS daily_transactions,
          (SELECT count(DISTINCT mbno) FROM demand_master
             WHERE COALESCE(balance_for_month, 0) > 0
               AND (demand_for_year * 12 + demand_for_month) < (EXTRACT(YEAR FROM COALESCE($1::date, CURRENT_DATE)) * 12 + EXTRACT(MONTH FROM COALESCE($1::date, CURRENT_DATE)))) AS defaulter_count
      `, [asOn]);
      const r = rows?.[0] ?? {};
      const n = (v: any) => Number(v) || 0;
      const totalMembers = n(r.total_members);
      const activeLoans = n(r.active_loans);
      const activeDeposits = n(r.active_deposits);

      return {
        totalMembers,
        activeLoans,
        totalLoanAmount: n(r.total_loan_amount),
        activeDeposits,
        totalDepositAmount: n(r.total_deposit_amount),
        dailyTransactions: n(r.daily_transactions),
        defaulterCount: n(r.defaulter_count),
        systemUtilization: (activeLoans + activeDeposits) / Math.max(totalMembers, 1) * 100,
      };
    } catch (error) {
      this.logger.error('Business health metrics collection failed', error.stack);
      return {
        totalMembers: 0,
        activeLoans: 0,
        totalLoanAmount: 0,
        activeDeposits: 0,
        totalDepositAmount: 0,
        dailyTransactions: 0,
        defaulterCount: 0,
        systemUtilization: 0,
      };
    }
  }

  private calculateOverallHealth(
    database: DatabaseHealthMetrics,
    application: ApplicationHealthMetrics,
    system: SystemResourceMetrics,
    business: BusinessHealthMetrics,
  ): OverallHealthStatus {
    const criticalIssues: string[] = [];
    const warnings: string[] = [];
    const recommendations: string[] = [];

    let score = 100;

    // Database health scoring
    if (database.connectionStatus === 'CRITICAL') {
      criticalIssues.push('Database connection is critical');
      score -= 30;
    } else if (database.connectionStatus === 'WARNING') {
      warnings.push('Database connection is slow');
      score -= 10;
    }

    if (database.dataIntegrity.status === 'CRITICAL_ISSUES') {
      criticalIssues.push('Critical data integrity issues found');
      score -= 25;
    } else if (database.dataIntegrity.status === 'ISSUES_FOUND') {
      warnings.push('Data integrity issues found');
      score -= 10;
    }

    // Application health scoring
    if (application.memoryUsage.percentage > 90) {
      criticalIssues.push('Memory usage is critically high');
      score -= 20;
    } else if (application.memoryUsage.percentage > 75) {
      warnings.push('Memory usage is high');
      score -= 10;
    }

    if (application.errorRate > 10) {
      criticalIssues.push('Error rate is too high');
      score -= 15;
    } else if (application.errorRate > 5) {
      warnings.push('Error rate is elevated');
      score -= 5;
    }

    // System resource scoring
    if (system.memory.percentage > 95) {
      criticalIssues.push('System memory is critically low');
      score -= 20;
    } else if (system.memory.percentage > 85) {
      warnings.push('System memory is low');
      score -= 10;
    }

    // Business metrics scoring
    if (business.defaulterCount > business.activeLoans * 0.1) {
      warnings.push('High number of defaulters');
      score -= 15;
    }

    // Generate recommendations
    if (warnings.length > 0 || criticalIssues.length > 0) {
      recommendations.push('Run system diagnostics to identify specific issues');
      recommendations.push('Consider scheduling maintenance during off-peak hours');
    }

    if (application.memoryUsage.percentage > 75) {
      recommendations.push('Consider increasing application memory allocation');
    }

    if (database.queryPerformance.averageResponseTime > 1000) {
      recommendations.push('Optimize database queries and consider indexing');
    }

    // Determine overall status
    let status: 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'DOWN' = 'HEALTHY';
    if (criticalIssues.length > 0) {
      status = 'CRITICAL';
    } else if (warnings.length > 0) {
      status = 'WARNING';
    }

    if (database.connectionStatus === 'CRITICAL') {
      status = 'DOWN';
      score = 0;
    }

    return {
      status,
      score: Math.max(0, score),
      criticalIssues,
      warnings,
      recommendations,
    };
  }

  private async checkForAlerts(healthMetrics: SystemHealthMetrics): Promise<void> {
    const now = new Date();

    // ES-991: alerts raised by these checks clear themselves when the condition is gone
    const stillTrue = new Set<string>();
    const raise = (type: 'CRITICAL' | 'WARNING' | 'INFO', component: string, message: string) => {
      stillTrue.add(`${component}|${message}`);
      this.createAlert(type, component, message, now);
    };
    const autoMessages = [
      ['Database', 'Database connection is critical'],
      ['Application', 'Memory usage is critically high'],
      ['Application', 'Memory usage is high'],
      ['Application', 'Error rate is too high'],
      ['Database', 'Critical data integrity issues found'],
    ];

    // Check for critical database issues
    if (healthMetrics.database.connectionStatus === 'CRITICAL') {
      raise('CRITICAL', 'Database', 'Database connection is critical');
    }

    // Check for high memory usage
    if (healthMetrics.application.memoryUsage.percentage > 90) {
      raise('CRITICAL', 'Application', 'Memory usage is critically high');
    } else if (healthMetrics.application.memoryUsage.percentage > 75) {
      raise('WARNING', 'Application', 'Memory usage is high');
    }

    // Check for high error rate
    if (healthMetrics.application.errorRate > 10) {
      raise('CRITICAL', 'Application', 'Error rate is too high');
    }

    // Check for data integrity issues
    if (healthMetrics.database.dataIntegrity.status === 'CRITICAL_ISSUES') {
      raise('CRITICAL', 'Database', 'Critical data integrity issues found');
    }

    for (const alert of this.activeAlerts) {
      if (!alert.resolved && autoMessages.some(([c, m]) => c === alert.component && m === alert.message) && !stillTrue.has(`${alert.component}|${alert.message}`)) {
        alert.resolved = true;
        alert.resolvedAt = now;
      }
    }
    // keep the list bounded: drop the oldest resolved alerts beyond 200
    if (this.activeAlerts.length > 200) {
      const keep = this.activeAlerts.filter(a => !a.resolved);
      const resolved = this.activeAlerts.filter(a => a.resolved).slice(-Math.max(0, 200 - keep.length));
      this.activeAlerts = [...keep, ...resolved].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    }
  }

  private createAlert(
    type: 'CRITICAL' | 'WARNING' | 'INFO',
    component: string,
    message: string,
    timestamp: Date,
  ): void {
    const alertId = `${component}-${type}-${timestamp.getTime()}`;

    // Check if similar alert already exists
    const existingAlert = this.activeAlerts.find(
      alert => alert.component === component && alert.message === message && !alert.resolved
    );

    if (!existingAlert) {
      const alert: HealthAlert = {
        id: alertId,
        type,
        component,
        message,
        timestamp,
        resolved: false,
      };

      this.activeAlerts.push(alert);
      this.logger.warn(`Health Alert [${type}] ${component}: ${message}`);
    }
  }

  private generateSystemRecommendations(
    healthStatus: SystemHealthMetrics,
    consistencyReport: any,
  ): string[] {
    const recommendations: string[] = [];

    // Add health-based recommendations
    recommendations.push(...healthStatus.overall.recommendations);

    // Add consistency-based recommendations
    if (consistencyReport.recommendations) {
      recommendations.push(...consistencyReport.recommendations);
    }

    // Add performance recommendations
    const performanceMetrics = this.getPerformanceMetrics();
    const slowEndpoints = performanceMetrics.filter(m => m.averageResponseTime > 2000);

    if (slowEndpoints.length > 0) {
      recommendations.push('Optimize slow API endpoints for better performance');
    }

    // Add business recommendations
    if (healthStatus.business.defaulterCount > 0) {
      recommendations.push('Review and follow up on defaulter accounts');
    }

    if (healthStatus.business.systemUtilization < 50) {
      recommendations.push('Consider member engagement initiatives to increase system utilization');
    }

    return [...new Set(recommendations)]; // Remove duplicates
  }

  private startPeriodicMonitoring(): void {
    // Run the full health check every hour (it includes the heavy data-consistency report). The first run is 2 minutes
    // after start-up so a problem that exists at boot is not hidden for an hour.
    const runHealthCheck = async () => {
      try {
        await runAsJob('health-check', () => this.getCurrentHealthStatus({ forceFresh: true }));
      } catch (error) {
        this.logger.error('Periodic health check failed', error.stack);
      }
    };
    setInterval(runHealthCheck, 60 * 60 * 1000).unref();
    setTimeout(runHealthCheck, 2 * 60 * 1000).unref();

    // Clean up old performance metrics every hour
    setInterval(() => {
      const cutoffTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
      for (const [key, metrics] of this.performanceMetrics.entries()) {
        if (metrics.lastAccessed < cutoffTime) {
          this.performanceMetrics.delete(key);
        }
      }
    }, 60 * 60 * 1000).unref(); // ES-991: do not keep the process alive
  }
}
