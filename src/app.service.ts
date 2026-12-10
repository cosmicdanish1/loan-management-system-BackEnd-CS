import { Injectable } from '@nestjs/common';
import { DataSource, MoreThan } from 'typeorm';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { DayEndProcess, DayEndStatus } from './modules/admin/entities/day-end-process.entity';

// A day-end row stuck in IN_PROGRESS (crash mid-run) must not block updates forever.
const DAY_END_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

// package.json sits at a different depth depending on how nest build lays out dist/,
// so walk up from this file instead of hard-coding a relative path.
function readBackendVersion(): string {
  let dir = __dirname;
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf-8')).version ?? 'unknown';
      } catch {
        return 'unknown';
      }
    }
    dir = dirname(dir);
  }
  return 'unknown';
}

export const BACKEND_VERSION = readBackendVersion();

// The desktop app and the server updater read this before acting, so an update never restarts
// the server in the middle of a day-end run. Fails open (false) if the lookup errors: /health must
// keep answering for the liveness probe.
export async function isDayEndInProgress(dataSource: DataSource): Promise<boolean> {
  try {
    const running = await dataSource.getRepository(DayEndProcess).count({
      where: {
        status: DayEndStatus.IN_PROGRESS,
        startedAt: MoreThan(new Date(Date.now() - DAY_END_STALE_AFTER_MS)),
      },
    });
    return running > 0;
  } catch {
    return false;
  }
}

@Injectable()
export class AppService {
  constructor(private readonly dataSource: DataSource) {}

  getAppInfo(): object {
    // ES-989: this is public, so it says only that the service is up (no version, environment or clock)
    return {
      name: 'Paper White Technology - LMS API',
      status: 'running',
    };
  }

  async getHealthCheck(): Promise<object> {
    // ES-989: public. The desktop updater needs the version and the day-end flag before anyone signs in, so those two stay;
    // uptime, environment and the server clock are not needed by anyone and are no longer given out.
    return {
      status: 'ok',
      version: BACKEND_VERSION,
      dayEndInProgress: await this.isDayEndInProgress(),
    };
  }

  private isDayEndInProgress(): Promise<boolean> {
    return isDayEndInProgress(this.dataSource);
  }
}
