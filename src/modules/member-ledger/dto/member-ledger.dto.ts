import { Type, Transform } from 'class-transformer';
import { IsString, IsOptional, IsDateString, IsEnum, IsNumberString } from 'class-validator';

export class GetMemberLedgerDto {
  @IsNumberString()
  memberNumber: string;

  @IsString()
  headCode: string;

  @IsDateString()
  fromDate: string;

  @IsDateString()
  toDate: string;

  @IsOptional()
  @IsEnum(['screen', 'printer'])
  outputType?: 'screen' | 'printer' = 'screen';
}

export class GetMemberDetailLedgerDto {
  @IsNumberString()
  memberNumber: string;

  @IsDateString()
  fromDate: string;

  @IsDateString()
  toDate: string;

  @IsOptional()
  @IsEnum(['screen', 'printer'])
  outputType?: 'screen' | 'printer' = 'screen';
}

export class MemberLedgerEntryDto {
  @Type(() => Number)
  transactionNo: number;
  @Type(() => Date)
  transactionDate: Date;
  voucherNo: string;
  narration: string;
  @Type(() => Number)
  debit: number;
  @Type(() => Number)
  credit: number;
  @Type(() => Number)
  balance: number;
  transactionType: 'DR' | 'CR';
  username: string;
}

export class MemberDetailLedgerEntryDto {
  date: string;
  accountHead: string;
  voucherNo: string;
  particulars: string;
  @Type(() => Number)
  debit: number;
  @Type(() => Number)
  credit: number;
  code: string;
  @Type(() => Number)
  balance?: number;
}

export class MemberLedgerSummaryDto {
  memberNumber: string;
  memberName: string;
  headCode: string;
  headName: string;
  fromDate: string;
  toDate: string;
  @Type(() => Number)
  openingBalance: number;
  @Type(() => Number)
  totalDebits: number;
  @Type(() => Number)
  totalCredits: number;
  @Type(() => Number)
  closingBalance: number;
  entries: MemberLedgerEntryDto[];
  @Type(() => Number)
  totalTransactions: number;
}

export class MemberDetailLedgerSummaryDto {
  memberNumber: string;
  memberName: string;
  officeNo?: string;
  officeName?: string;
  fromDate: string;
  toDate: string;
  openingByCode?: Record<string, number>;
  entries: MemberDetailLedgerEntryDto[];
  @Type(() => Number)
  totalDebits: number;
  @Type(() => Number)
  totalCredits: number;
}

export class HeadMasterDto {
  code: string;
  headName: string;
}

export class ValidateMemberDto {
  @IsNumberString()
  memberNumber: string;
}

export interface MemberLedgerHeadAvailabilityDto {
  code: string;
  headName: string;
  transactionCount: number;
  hasData: boolean;
}

export interface MemberLedgerContextDto {
  exists: boolean;
  memberName?: string;
  memberNumber: string;
  minDate: string | null;
  maxDate: string | null;
  heads: MemberLedgerHeadAvailabilityDto[];
}
