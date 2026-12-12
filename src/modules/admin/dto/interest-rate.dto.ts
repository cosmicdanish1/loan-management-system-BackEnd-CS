import { Type, Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsNumber,
  IsDateString,
  Min,
  Max,
} from 'class-validator';
import {
  InterestRateType,
  InterestCalculationMethod,
} from '../entities/interest-rate.entity';

export class CreateInterestRateDto {
  @ApiProperty({
    description: 'Interest rate name',
    example: 'Personal Loan Rate',
  })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({
    description: 'Interest rate description',
    example: 'Standard interest rate for personal loans',
    required: false,
  })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({
    description: 'Type of interest rate',
    enum: InterestRateType,
    example: InterestRateType.LOAN,
  })
  @IsEnum(InterestRateType)
  type: InterestRateType;

  @ApiProperty({
    description: 'Interest rate percentage',
    example: 12.5,
    minimum: 0,
    maximum: 100,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  rate: number;

  @ApiProperty({
    description: 'Interest calculation method',
    enum: InterestCalculationMethod,
    example: InterestCalculationMethod.REDUCING_BALANCE,
    default: InterestCalculationMethod.SIMPLE,
  })
  @IsEnum(InterestCalculationMethod)
  @IsOptional()
  calculationMethod?: InterestCalculationMethod = InterestCalculationMethod.SIMPLE;

  @ApiProperty({
    description: 'Minimum amount for this rate',
    example: 10000,
    required: false,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  minAmount?: number;

  @ApiProperty({
    description: 'Maximum amount for this rate',
    example: 1000000,
    required: false,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  maxAmount?: number;

  @ApiProperty({
    description: 'Minimum tenure in days',
    example: 30,
    required: false,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  minTenure?: number;

  @ApiProperty({
    description: 'Maximum tenure in days',
    example: 3650,
    required: false,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  maxTenure?: number;

  @ApiProperty({
    description: 'Whether the rate is active',
    example: true,
    default: true,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean = true;

  @ApiProperty({
    description: 'Effective from date',
    example: '2024-01-01',
  })
  @IsDateString()
  effectiveFrom: string;

  @ApiProperty({
    description: 'Effective to date',
    example: '2024-12-31',
    required: false,
  })
  @IsDateString()
  @IsOptional()
  effectiveTo?: string;
}

export class UpdateInterestRateDto {
  @ApiProperty({
    description: 'Interest rate name',
    example: 'Personal Loan Rate',
    required: false,
  })
  @IsString()
  @IsOptional()
  name?: string;

  @ApiProperty({
    description: 'Interest rate description',
    example: 'Standard interest rate for personal loans',
    required: false,
  })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({
    description: 'Interest rate percentage',
    example: 12.5,
    minimum: 0,
    maximum: 100,
    required: false,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  @IsOptional()
  rate?: number;

  @ApiProperty({
    description: 'Interest calculation method',
    enum: InterestCalculationMethod,
    example: InterestCalculationMethod.REDUCING_BALANCE,
    required: false,
  })
  @IsEnum(InterestCalculationMethod)
  @IsOptional()
  calculationMethod?: InterestCalculationMethod;

  @ApiProperty({
    description: 'Minimum amount for this rate',
    example: 10000,
    required: false,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  minAmount?: number;

  @ApiProperty({
    description: 'Maximum amount for this rate',
    example: 1000000,
    required: false,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  maxAmount?: number;

  @ApiProperty({
    description: 'Minimum tenure in days',
    example: 30,
    required: false,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  minTenure?: number;

  @ApiProperty({
    description: 'Maximum tenure in days',
    example: 3650,
    required: false,
  })
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  maxTenure?: number;

  @ApiProperty({
    description: 'Whether the rate is active',
    example: true,
    required: false,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiProperty({
    description: 'Effective from date',
    example: '2024-01-01',
    required: false,
  })
  @IsDateString()
  @IsOptional()
  effectiveFrom?: string;

  @ApiProperty({
    description: 'Effective to date',
    example: '2024-12-31',
    required: false,
  })
  @IsDateString()
  @IsOptional()
  effectiveTo?: string;
}

export class InterestRateResponseDto {
  @Type(() => Number)
  @ApiProperty()
  id: number;

  @ApiProperty()
  name: string;

  @ApiProperty()
  description?: string;

  @ApiProperty({ enum: InterestRateType })
  type: InterestRateType;

  @Type(() => Number)
  @ApiProperty()
  rate: number;

  @ApiProperty({ enum: InterestCalculationMethod })
  calculationMethod: InterestCalculationMethod;

  @Type(() => Number)
  @ApiProperty()
  minAmount?: number;

  @Type(() => Number)
  @ApiProperty()
  maxAmount?: number;

  @Type(() => Number)
  @ApiProperty()
  minTenure?: number;

  @Type(() => Number)
  @ApiProperty()
  maxTenure?: number;

  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @ApiProperty()
  isActive: boolean;

  @Type(() => Date)
  @ApiProperty()
  effectiveFrom: Date;

  @Type(() => Date)
  @ApiProperty()
  effectiveTo?: Date;

  @Type(() => Date)
  @ApiProperty()
  createdAt: Date;

  @Type(() => Date)
  @ApiProperty()
  updatedAt: Date;
}
