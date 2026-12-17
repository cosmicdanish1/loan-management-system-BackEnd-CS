import {
  BadRequestException,
  InternalServerErrorException,
  Controller,
  Post,
  Get,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiBody,
  ApiQuery,
} from '@nestjs/swagger';
import { BackupService, BackupOptions, BackupResult, BackupInfo } from './backup.service';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';

@ApiTags('Database Backup')
@Controller('backup')
@ApiBearerAuth()
export class BackupController {
  constructor(private readonly backupService: BackupService) {}

  @RequireMenuAction('DATABASE_BACKUP')
  @Post('create')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create database backup' })
  @ApiResponse({
    status: 200,
    description: 'Backup created successfully',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid backup options',
  })
  @ApiResponse({
    status: 500,
    description: 'Backup creation failed',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        destinationPath: {
          type: 'string',
          description: 'Destination directory path for backup',
          example: 'C:\\Backups',
        },
        includeSchema: {
          type: 'boolean',
          description: 'Include database schema in backup',
          default: true,
        },
        includeData: {
          type: 'boolean',
          description: 'Include data in backup',
          default: true,
        },
        compressionLevel: {
          type: 'number',
          description: 'Compression level (0-9)',
          default: 6,
        },
        customName: {
          type: 'string',
          description: 'Custom backup name (optional)',
        },
      },
      required: ['destinationPath'],
    },
  })
  async createBackup(@Body() options: BackupOptions): Promise<BackupResult> {
    const result = await this.backupService.createBackup(options);
    // ES-1094: a failed backup used to come back as HTTP 200 with success:false, so the window said "Backup done". It is now an error.
    if (!result.success) {
      if (/allowed backup destination|destinationPath/i.test(result.message || "")) throw new BadRequestException(result.message);
      throw new InternalServerErrorException(result.message || "Backup failed");
    }
    return result;
  }

  @RequireMenuAction('DATABASE_BACKUP') // ES-364: every /backup route needs the Database BackUp right (administrators have it)
  @Post('validate-destination')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate backup destination path' })
  @ApiResponse({
    status: 200,
    description: 'Destination validation result',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        destinationPath: {
          type: 'string',
          description: 'Path to validate',
          example: 'C:\\Backups',
        },
      },
      required: ['destinationPath'],
    },
  })
  async validateDestination(
    @Body() body: { destinationPath: string },
  ): Promise<{ valid: boolean; message: string }> {
    // An empty body used to be accepted and answered with a result about "undefined"; the folder must be named.
    if (typeof body?.destinationPath !== 'string' || body.destinationPath.trim() === '') {
      throw new BadRequestException('destinationPath is required');
    }
    return this.backupService.validateDestination(body.destinationPath);
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Get('list')
  @ApiOperation({ summary: 'Get list of existing backups' })
  @ApiResponse({
    status: 200,
    description: 'List of backups retrieved successfully',
  })
  @ApiQuery({
    name: 'backupPath',
    required: false,
    description: 'Custom backup directory path',
  })
  async getBackupList(
    @Query('backupPath') backupPath?: string,
  ): Promise<BackupInfo[]> {
    return this.backupService.getBackupList(backupPath);
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Get('test-connection')
  @ApiOperation({ summary: 'Test database connection' })
  @ApiResponse({
    status: 200,
    description: 'Connection test result',
  })
  async testConnection(): Promise<{ connected: boolean; message: string }> {
    return this.backupService.testConnection();
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Get('database-info')
  @ApiOperation({ summary: 'Get database configuration information' })
  @ApiResponse({
    status: 200,
    description: 'Database information retrieved successfully',
  })
  async getDatabaseInfo(): Promise<any> {
    return this.backupService.getDatabaseInfo();
  }

  @RequireMenuAction('DATABASE_BACKUP')
  @Post('cleanup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Clean up old backups based on retention policy' })
  @ApiResponse({
    status: 200,
    description: 'Cleanup completed successfully',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        backupPath: {
          type: 'string',
          description: 'Backup directory path (optional)',
        },
        retentionDays: {
          type: 'number',
          description: 'Number of days to retain backups (optional)',
          default: 30,
        },
      },
    },
  })
  async cleanupOldBackups(
    @Body() body: { backupPath?: string; retentionDays?: number },
  ): Promise<{ deletedCount: number; message: string }> {
    // No body still means "use the configured folder and retention" (the Database Backup window's Clean up button
    // sends none). A value that IS sent must make sense: a negative or non-numeric retention put the cut-off in the
    // future and would have deleted every backup.
    if (body?.retentionDays !== undefined && (!Number.isInteger(body.retentionDays) || body.retentionDays < 1 || body.retentionDays > 3650)) {
      throw new BadRequestException('retentionDays must be a whole number from 1 to 3650');
    }
    if (body?.backupPath !== undefined && (typeof body.backupPath !== 'string' || body.backupPath.trim() === '')) {
      throw new BadRequestException('backupPath must be a folder path');
    }
    const deletedCount = await this.backupService.cleanupOldBackups(
      body.backupPath,
      body.retentionDays,
    );
    
    return {
      deletedCount,
      message: `Cleaned up ${deletedCount} old backup files`,
    };
  }
}