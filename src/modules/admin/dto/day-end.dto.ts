import { Transform, Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  IsDateString,
  IsOptional,
  IsBoolean,
  IsArray,
  IsEnum,
} from 'class-validator';
import {
  DayEndStatus,
  DayEndProcessType,
  DayEndProcessStep,
} from '../entities/day-end-process.entity';

export class InitiateDayEndDto {
  @ApiProperty({
    description: 'ES-1014: true = the user has seen that vouchers dated on or before this day are still PENDING and wants to close the day anyway. Without it such a day is refused.',
    example: false,
    required: false,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  confirmPendingVouchers?: boolean;

  @ApiProperty({
    description: 'Date for which day-end processing should be performed',
    example: '2024-01-15',
  })
  @IsDateString()
  processDate: string;

  @ApiProperty({
    description: 'ES-990: the next working date chosen on the Day End screen (after a holiday it can be more than one day ahead). Optional: when left out, the next day is used.',
    example: '2024-01-16',
    required: false,
  })
  @IsDateString()
  @IsOptional()
  nextWorkingDate?: string;

  @ApiProperty({
    description: 'Ignored (ES-753): a day that Day-End has already closed is never processed again',
    example: false,
    default: false,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  forceReprocess?: boolean = false;

  @ApiProperty({
    description: 'Specific process types to run (if not provided, all will run)',
    enum: DayEndProcessType,
    isArray: true,
    required: false,
  })
  @IsArray()
  @IsEnum(DayEndProcessType, { each: true })
  @IsOptional()
  processTypes?: DayEndProcessType[];
}

export class DayEndProcessResponseDto {
  @Type(() => Number)
  @ApiProperty()
  id: number;

  @Type(() => Date)
  @ApiProperty()
  processDate: Date;

  @ApiProperty({ enum: DayEndStatus })
  status: DayEndStatus;

  @Type(() => Date)
  @ApiProperty()
  startedAt: Date;

  @Type(() => Date)
  @ApiProperty()
  completedAt?: Date;

  @Type(() => Date)
  @ApiProperty()
  failedAt?: Date;

  @ApiProperty()
  errorMessage?: string;

  @ApiProperty()
  processResults?: any;

  @ApiProperty()
  processSteps?: DayEndProcessStep[];

  @Type(() => Number)
  @ApiProperty()
  initiatedBy?: number;

  @Type(() => Number)
  @ApiProperty()
  duration?: number;

  @Type(() => Date)
  @ApiProperty()
  createdAt: Date;

  @Type(() => Date)
  @ApiProperty()
  updatedAt: Date;
}

export class DayEndSummaryDto {
  @Type(() => Date)
  @ApiProperty()
  processDate: Date;

  @Type(() => Number)
  @ApiProperty()
  totalSteps: number;

  @Type(() => Number)
  @ApiProperty()
  completedSteps: number;

  @Type(() => Number)
  @ApiProperty()
  failedSteps: number;

  @ApiProperty()
  overallStatus: DayEndStatus;

  @Type(() => Number)
  @ApiProperty()
  duration?: number;

  @ApiProperty()
  interestCalculations?: {
    loansProcessed: number;
    depositsProcessed: number;
    totalInterestPosted: number;
  };

  @ApiProperty()
  backupInfo?: {
    backupSize: number;
    backupPath: string;
    backupTime: Date;
  };

  @ApiProperty()
  validationResults?: {
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    warnings: string[];
  };
}

export class InterestCalculationResultDto {
  @Type(() => Number)
  @ApiProperty()
  accountId: number;

  @ApiProperty()
  accountNumber: string;

  @ApiProperty()
  memberName: string;

  @Type(() => Number)
  @ApiProperty()
  principalAmount: number;

  @Type(() => Number)
  @ApiProperty()
  interestRate: number;

  @Type(() => Number)
  @ApiProperty()
  interestAmount: number;

  @Type(() => Date)
  @ApiProperty()
  calculationDate: Date;

  @ApiProperty()
  status: string;
}
