import { Type } from 'class-transformer';
import { IsDateString, IsNumber, IsOptional, IsString, Min, Max } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class UpdateSavingInterestDto {
  @ApiProperty({
    description: 'Start date for interest calculation period',
    example: '2025-01-01',
  })
  @IsDateString()
  fromDate: string;

  @ApiProperty({
    description: 'End date for interest calculation period',
    example: '2025-03-31',
  })
  @IsDateString()
  toDate: string;

  @ApiProperty({
    description: 'Annual interest rate percentage',
    example: 4.0,
    minimum: 0,
    maximum: 50,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(50)
  interestRate: number;

  @ApiProperty({
    description: 'Account head code for savings accounts',
    example: 'A1001',
    required: false,
  })
  @IsOptional()
  @IsString()
  accountHead?: string;

  @ApiProperty({
    description: 'Account type code (SB / RD / FD) stored as int_type in interest_master',
    example: 'SB',
    required: false,
  })
  @IsOptional()
  @IsString()
  accountType?: string;

  @ApiProperty({
    description: 'Yearly Fund Process only: the year\'s group insurance lump sum, deducted from every member\'s RD/CD (DR L1004 / CR L1003). Omit to skip the insurance.',
    example: 1700000,
    required: false,
  })
  @Type(() => Number)
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  insuranceLumpSum?: number;

  @ApiProperty({
    description: 'Voucher number for this interest run',
    example: 'INT2025001',
    required: false,
  })
  @IsOptional()
  @IsString()
  voucherNumber?: string;

  @ApiProperty({
    description: 'Narration for interest entries',
    example: 'Interest credited for Q1 2025',
    required: false,
  })
  @IsOptional()
  @IsString()
  narration?: string;

  @ApiProperty({
    description: 'Filter interest calculation to a single member (specific_member mode)',
    example: '1001',
    required: false,
  })
  @IsOptional()
  @IsString()
  memberNo?: string;

  @ApiProperty({
    description: 'GL head code for the balancing interest-expense debit leg. No real "interest paid on savings" head currently exists in headmaster (checked) — defaults to a confirmed-wrong placeholder (L1028) until a real one is decided.',
    example: 'L1028',
    required: false,
  })
  @IsOptional()
  @IsString()
  expenseHeadCode?: string;
}

export class InterestCalculationResultDto {
  @ApiProperty({ description: 'Member number' })
  memberNumber: string;

  @ApiProperty({ description: 'Member name' })
  memberName: string;

  @ApiProperty({ description: 'Account number' })
  accountNumber: string;

  @Type(() => Number)
  @ApiProperty({ description: 'Opening balance for the period' })
  openingBalance: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Total debits during the period' })
  totalDebit: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Total credits during the period' })
  totalCredit: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Average minimum daily balance' })
  averageBalance: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Calculated interest amount' })
  interestAmount: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Closing balance after interest' })
  closingBalance: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Number of days in calculation period' })
  days: number;
}

export class InterestRunSummaryDto {
  @Type(() => Number)
  @ApiProperty({ description: 'Total number of eligible members' })
  totalMembers: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Total interest amount calculated' })
  totalInterestAmount: number;

  @ApiProperty({ description: 'Interest calculation period start date' })
  fromDate: string;

  @ApiProperty({ description: 'Interest calculation period end date' })
  toDate: string;

  @Type(() => Number)
  @ApiProperty({ description: 'Interest rate used' })
  interestRate: number;

  @ApiProperty({ description: 'Voucher number for this run' })
  voucherNumber: string;

  @ApiProperty({ description: 'Timestamp when calculation was performed' })
  calculationDate: string;

  @ApiProperty({ description: 'Individual member calculations', type: [InterestCalculationResultDto] })
  memberCalculations: InterestCalculationResultDto[];

  @ApiProperty({ description: 'Preview only (ES-754): members whose calculation failed, left out of the totals. Absent when none failed.', required: false })
  failedMembers?: Array<{ memberNumber: string; memberName: string; error: string }>;
}

export class InterestHistoryDto {
  @Type(() => Number)
  @ApiProperty({ description: 'Interest run ID' })
  id: number;

  @ApiProperty({ description: 'Interest type' })
  intType: string;

  @ApiProperty({ description: 'Period start date' })
  fromDate: string;

  @ApiProperty({ description: 'Period end date' })
  toDate: string;

  @Type(() => Number)
  @ApiProperty({ description: 'Interest rate used' })
  rate: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Total amount paid in this run' })
  totalAmount: number;

  @Type(() => Number)
  @ApiProperty({ description: 'Number of members who received interest' })
  memberCount: number;
}