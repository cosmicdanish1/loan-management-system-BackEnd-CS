import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Put,
  Req,
  UseGuards,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';
import { BackupService } from '../services/backup.service';
import { BackupScheduleService } from '../services/backup-schedule.service';
import {
  CreateBackupDto,
  RestoreBackupDto,
  BackupResponseDto,
  BackupInfoDto,
  RestoreResultDto,
  BackupVerificationDto,
} from '../dto';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { AlertBridge } from '../../alerts/alert-bridge';

@ApiTags('Backup & Restore')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard, PermissionsGuard)
@Controller('admin/backup')
export class BackupController {
  constructor(private readonly backupService: BackupService, private readonly schedule: BackupScheduleService) {}

  @RequireMenuAction('DATABASE_BACKUP')
  @Post('create')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Create database backup' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Backup created successfully',
    type: BackupResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Backup creation failed',
  })
  async createBackup(
    @Body() createBackupDto: CreateBackupDto,
  ): Promise<BackupResponseDto> {
    return this.backupService.createDatabaseBackup(createBackupDto.backupName);
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Post('restore')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Restore database from backup' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Database restore completed',
    type: RestoreResultDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Backup file not found',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Restore failed',
  })
  async restoreBackup(
    @Body() restoreBackupDto: RestoreBackupDto,
    @Req() req?: any,
  ): Promise<RestoreResultDto> {
    AlertBridge.get()?.criticalAction({ by: req?.user?.username, action: 'Database restore started', detail: String(restoreBackupDto.filename).slice(0, 80) });
    const result = await this.backupService.restoreDatabase(restoreBackupDto.filename);
    // ES-1032: a restore that failed used to answer 201 with success:false hidden in the body, so a client that reads only the
    // HTTP status showed success. A failed restore is now a 500 that carries the reason.
    if (!result.success) {
      throw new HttpException({ statusCode: 500, message: result.message, code: 'RESTORE_FAILED', error: 'Restore failed' }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
    return result;
  }

  // Automatic backup: on/off, time of day, how long to keep, last result, and "back up now" (Settings > Backups)
  @RequireMenuAction('DATABASE_BACKUP')
  @Get('schedule')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Automatic backup settings and the result of the last run' })
  async getSchedule() {
    return this.schedule.getStatus();
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Put('schedule')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Change the automatic backup: enabled, time (HH:mm) and keepDays' })
  async updateSchedule(@Body() body: { enabled?: boolean; time?: string; keepDays?: number }, @Req() req: any) {
    return this.schedule.updateSettings(body, req?.user?.username ?? null);
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Post('schedule/run-now')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Start an automatic-style backup now (returns at once; the status shows when it is done)' })
  async runScheduleNow(@Req() req: any) {
    return this.schedule.runNow(req?.user?.username ?? null);
  }

  @Get('list')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'List all available backups' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Backups retrieved successfully',
    type: [BackupInfoDto],
  })
  async listBackups(): Promise<BackupInfoDto[]> {
    return this.backupService.listBackups();
  }

  @Get('verify/:filename')
  @Roles(UserRole.ADMIN, UserRole.MANAGER)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Verify backup integrity' })
  @ApiParam({ name: 'filename', type: String, description: 'Backup filename' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Backup verification completed',
    type: BackupVerificationDto,
  })
  async verifyBackup(
    @Param('filename') filename: string,
    @Query('deep') deep?: string,
  ): Promise<BackupVerificationDto> {
    // the service checks the name and looks in the configured backup folder (the path used to be built here from the raw name)
    // ES-355: the default check is quick (checksum / start and end of the file); ?deep=true also decrypts a whole .sql.safe file
    const isValid = await this.backupService.verifyBackupByName(filename, deep === 'true');

    return {
      filename,
      isValid,
      message: isValid ? 'Backup is valid' : 'Backup is corrupted or invalid',
    };
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Delete(':filename')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.PERFORM_BACKUP)
  @ApiOperation({ summary: 'Delete backup file' })
  @ApiParam({ name: 'filename', type: String, description: 'Backup filename' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Backup deleted successfully',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'Backup file not found',
  })
  async deleteBackup(
    @Param('filename') filename: string,
  ): Promise<{ message: string }> {
    return this.backupService.deleteBackup(filename);
  }
}
