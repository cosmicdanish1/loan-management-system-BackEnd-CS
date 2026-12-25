import { Controller, Get, Logger } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { Public } from '../auth/decorators';
import { SkipLicenseCheck } from '../license/license.guard';
import { StaffHttpsService } from './staff-https.service';
import { StaffSettingsService } from './staff-settings.service';

/** Raise when a change to the staff-app pages would break an app that is already installed. */
export const STAFF_APP_INTERFACE_VERSION = 1;
/** Older phone apps are told to update. */
export const STAFF_APP_OLDEST_VERSION = '1.0.0';

/** ES-1247: the first page a phone asks, before anyone signs in. Only these five values: no member, user or database details. */
@ApiTags('Staff App')
@Controller('staff-app')
export class StaffHelloController {
  private readonly logger = new Logger(StaffHelloController.name);

  constructor(private readonly dataSource: DataSource, private readonly https: StaffHttpsService, private readonly settings: StaffSettingsService) {}

  @Public()
  @SkipLicenseCheck()
  @Get('hello')
  @ApiOperation({ summary: 'Which server this is, and which app versions it accepts' })
  async hello() {
    return {
      serverId: this.https.serverId,
      societyName: await this.societyName(),
      interfaceVersion: STAFF_APP_INTERFACE_VERSION,
      oldestAppVersion: STAFF_APP_OLDEST_VERSION,
      appLockMinutes: await this.settings.appLockMinutes(), // ES-1267
    };
  }

  private async societyName(): Promise<string | null> {
    try {
      const rows = await this.dataSource.query('SELECT name FROM society_details LIMIT 1');
      return String(rows[0]?.name ?? '').trim() || null;
    } catch (e) {
      this.logger.warn(`Society name not available: ${(e as Error).message}`);
      return null; // the phone can still recognise the server by its ID
    }
  }
}
