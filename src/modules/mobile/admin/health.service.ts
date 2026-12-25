import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as os from 'os';
import * as v8 from 'v8';
import { DataSource } from 'typeorm';
import { BACKEND_VERSION } from '../../../app.service';
import { AlertSettingsService } from '../../alerts/alert-settings.service';
import { DiscordClientService } from '../../alerts/discord-client.service';
import { TelegramClientService } from '../../alerts/telegram-client.service';
import { MOBILE_DS } from '../mobile.constants';
import { AdmissionService } from '../queue/admission.service';
import { officeStateAt, parseOfficeDays } from '../status/office-hours';
import { mobileTraffic } from './mobile-traffic';

const MB = 1024 * 1024;

/** ES-244: is the server that members depend on well? Read-only. */
@Injectable()
export class HealthService {
  constructor(
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
    private readonly admission: AdmissionService,
    private readonly alerts: AlertSettingsService,
    private readonly telegram: TelegramClientService,
    private readonly discord: DiscordClientService,
  ) {}

  private async database() {
    const start = Date.now();
    try {
      const [s] = await this.ds.query(
        `SELECT (SELECT count(*)::int FROM pg_stat_activity) AS connections, current_setting('max_connections')::int AS "maxConnections"`,
      );
      const pool: any = (this.ds.driver as any)?.master;
      return {
        ok: true, ms: Date.now() - start, ...s,
        pool: pool ? { size: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: pool.options?.max ?? null } : null,
      };
    } catch {
      return { ok: false, ms: Date.now() - start, connections: null, maxConnections: null, pool: null };
    }
  }

  private disk() {
    try {
      const s = fs.statfsSync(process.cwd());
      return { freeGb: Math.round((s.bavail * s.bsize) / (1024 * MB)), totalGb: Math.round((s.blocks * s.bsize) / (1024 * MB)) };
    } catch {
      return null;
    }
  }

  private async office() {
    try {
      const rows = await this.ds.query(`SELECT key, value FROM mobile_setting`);
      const s = Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
      const open = s.office_open || '10:00';
      const close = s.office_close || '18:00';
      const days = parseOfficeDays(s.office_days || '');
      return { open, close, days, isOpenNow: officeStateAt(new Date(), open, close, days).isOpen, maintenance: s.maintenance_enabled === 'true' };
    } catch {
      return null;
    }
  }

  async summary() {
    const [database, office] = await Promise.all([this.database(), this.office()]);
    const heap = v8.getHeapStatistics();
    const settings = this.alerts.list();
    return {
      server: {
        version: BACKEND_VERSION,
        startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
        heapMb: Math.round(heap.used_heap_size / MB),
        heapLimitMb: Math.round(heap.heap_size_limit / MB),
        pcMemoryPercent: Math.round((1 - os.freemem() / os.totalmem()) * 100),
        disk: this.disk(),
      },
      database,
      office,
      traffic: mobileTraffic.summary(),
      queue: this.admission.stats(),
      alerts: {
        telegram: !!settings.telegramEnabled && this.telegram.isConfigured(),
        discord: !!settings.discordEnabled && this.discord.anyConfigured(),
      },
    };
  }
}
