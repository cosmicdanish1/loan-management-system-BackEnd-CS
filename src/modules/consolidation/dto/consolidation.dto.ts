import { Type } from 'class-transformer';
import { IsString, IsOptional, IsDateString, IsEnum } from 'class-validator';

export class GetConsolidationDto {
  @IsDateString()
  date: string;

  @IsOptional()
  @IsEnum(['screen', 'printer'])
  outputType?: 'screen' | 'printer' = 'screen';
}

export class ConsolidationEntryDto {
  headCode: string;
  headName: string;
  @Type(() => Number)
  receipts: number;
  @Type(() => Number)
  payments: number;
  @Type(() => Number)
  netAmount: number;
}

export class ConsolidationSummaryDto {
  date: string;
  @Type(() => Number)
  totalReceipts: number;
  @Type(() => Number)
  totalPayments: number;
  @Type(() => Number)
  netBalance: number;
  entries: ConsolidationEntryDto[];
  @Type(() => Number)
  totalHeads: number;
}