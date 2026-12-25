import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** ES-1267: 1 day, which is also what the app uses when the server sends nothing. */
export const DEFAULT_APP_LOCK_MINUTES = 1440;

/** Settings of the phone app that an administrator changes on the desktop (window "Staff Phones"). */
@Injectable()
export class StaffSettingsService implements OnModuleInit {
  private readonly logger = new Logger(StaffSettingsService.name);

  constructor(private readonly db: DataSource) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.db.query(`CREATE TABLE IF NOT EXISTS staff_app_settings (
        name varchar(60) PRIMARY KEY,
        value varchar(200) NOT NULL,
        updated_by varchar(100),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    } catch (e) {
      this.logger.error(`The table for the phone app settings could not be made: ${(e as Error).message}`);
    }
  }

  /** How long the phone app stays unlocked after the right PIN or fingerprint. 0 asks every time. */
  async appLockMinutes(): Promise<number> {
    try {
      const [row] = await this.db.query(`SELECT value FROM staff_app_settings WHERE name = 'appLockMinutes'`);
      const minutes = row ? Number(row.value) : NaN;
      return Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : DEFAULT_APP_LOCK_MINUTES;
    } catch (e) {
      this.logger.warn(`Phone app settings not available: ${(e as Error).message}`);
      return DEFAULT_APP_LOCK_MINUTES;
    }
  }

  async setAppLockMinutes(minutes: number, by: string): Promise<void> {
    await this.db.query(
      `INSERT INTO staff_app_settings (name, value, updated_by) VALUES ('appLockMinutes', $1, $2)
       ON CONFLICT (name) DO UPDATE SET value = $1, updated_by = $2, updated_at = now()`,
      [String(minutes), by],
    );
  }
}
