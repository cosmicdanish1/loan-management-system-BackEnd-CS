import { Type } from 'class-transformer';
import { IsDateString, IsOptional, IsString, IsNumber } from 'class-validator';

export class GetCashBookDto {
  @IsDateString()
  date: string;

  @IsOptional()
  @IsString()
  outputType?: 'screen' | 'printer';
}

export class CashBookEntryDto {
  code: string;
  headName: string;
  @Type(() => Number)
  receipt: number;
  @Type(() => Number)
  payment: number;
  @Type(() => Number)
  balance?: number;
}

export class CashBookSummaryDto {
  date: string;
  @Type(() => Number)
  totalReceipts: number;
  @Type(() => Number)
  totalPayments: number;
  @Type(() => Number)
  netBalance: number;
  entries: CashBookEntryDto[];
  @Type(() => Number)
  openingBalance: number;
  @Type(() => Number)
  closingBalance: number;
}

export class CreateTransactionDto {
  @IsString()
  transType: string; // 'CR' or 'DR'

  @IsDateString()
  transDate: string;

  @IsOptional()
  @IsString()
  memberCode?: string; // mbno

  @IsString()
  headCode: string; // code

  @IsString()
  headName: string; // for display purposes

  @Type(() => Number)
  @IsNumber()
  debit: number;

  @Type(() => Number)
  @IsNumber()
  credit: number;

  @IsOptional()
  @IsString()
  narration?: string;

  @IsOptional()
  @IsString()
  voucherNo?: string; // receipt_vchr_no

  @IsOptional()
  @IsString()
  createdBy?: string; // username
}