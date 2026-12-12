import { Type, Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional, IsNotEmpty } from 'class-validator';

export class CreateBackupDto {
  @ApiProperty({
    description: 'Custom name for the backup (optional)',
    example: 'monthly_backup',
    required: false,
  })
  @IsString()
  @IsOptional()
  backupName?: string;
}

export class RestoreBackupDto {
  @ApiProperty({
    description: 'Filename of the backup to restore',
    example: 'backup_2024-01-15T10-30-00-000Z.sql',
  })
  @IsString()
  @IsNotEmpty()
  filename: string;
}

export class BackupResponseDto {
  @ApiProperty()
  filename: string;

  @ApiProperty()
  path: string;

  @Type(() => Number)
  @ApiProperty()
  size: number;

  @ApiProperty()
  checksum: string;

  @Type(() => Date)
  @ApiProperty()
  createdAt: Date;
}

export class BackupInfoDto {
  @ApiProperty()
  filename: string;

  @ApiProperty()
  path: string;

  @Type(() => Number)
  @ApiProperty()
  size: number;

  @ApiProperty()
  checksum: string;

  @Type(() => Date)
  @ApiProperty()
  createdAt: Date;

  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @ApiProperty()
  isValid: boolean;
}

export class RestoreResultDto {
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @ApiProperty()
  success: boolean;

  @ApiProperty()
  message: string;

  @Type(() => Date)
  @ApiProperty()
  restoredAt: Date;
}

export class BackupVerificationDto {
  @ApiProperty()
  filename: string;

  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @ApiProperty()
  isValid: boolean;

  @ApiProperty()
  message: string;
}
