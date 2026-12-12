 import { Type } from 'class-transformer';
import { IsString, IsOptional, IsDateString, IsEnum, IsNumber, IsIn, Min, Max} from 'class-validator';

export class GetDayBookDto {
  @IsDateString()
  date: string;

  @IsOptional()
  @IsEnum(['screen', 'printer'])
  outputType?: 'screen' | 'printer' = 'screen';

  @IsOptional()
  @IsIn(['all', 'sb', 'savings', 'cd'])
  filterType?: 'all' | 'sb' | 'savings' | 'cd' = 'all';
}

export class DayBookEntryDto {
  mbNo: string;
  memberName: string;
  voucherNo: string;
  transactionType: 'CR' | 'DR';
  @Type(() => Number)
  amount: number;
  headCode: string;
  headName: string;
  narration: string;
  username: string;
  /** Mode of payment from the ledger (C = cash, B / other = transfer). */
  modeOfPay: string;
  @Type(() => Date)
  transactionTime: Date;
}

export class DayBookSummaryDto {
  date: string;
  @Type(() => Number)
  totalReceipts: number;
  @Type(() => Number)
  totalPayments: number;
  @Type(() => Number)
  netBalance: number;
  @Type(() => Number)
  openingBalance: number;
  @Type(() => Number)
  closingBalance: number;
  entries: DayBookEntryDto[];
  @Type(() => Number)
  totalTransactions: number;
}

/** One line of the grouped Day-Book (the all-heads report): a member's leg on a voucher. */
export class DayBookGroupEntryDto {
  mbNo: string;
  memberName: string;
  voucherNo: string;
  @Type(() => Number)
  amount: number;
  username: string;
}

export class DayBookHeadGroupDto {
  headCode: string;
  headName: string;
  entries: DayBookGroupEntryDto[];
  @Type(() => Number)
  total: number;
}

/**
 * The all-heads Day-Book: every ledger leg of the day except Cash-In-Hand,
 * grouped Payment (DR) / Receipt (CR) by head, as the legacy. The two totals are the sums of the listed legs and
 * Closing = Opening + Total Receipt - Total Payment; the real cash movement is in cashReceipts / cashPayments.
 */
export class DayBookGroupedDto {
  date: string;
  @Type(() => Number)
  openingBalance: number;
  @Type(() => Number)
  totalReceipts: number;
  @Type(() => Number)
  totalPayments: number;
  @Type(() => Number)
  netBalance: number;
  @Type(() => Number)
  closingBalance: number;
  @Type(() => Number)
  cashReceipts: number;
  @Type(() => Number)
  cashPayments: number;
  paymentGroups: DayBookHeadGroupDto[];
  receiptGroups: DayBookHeadGroupDto[];
  @Type(() => Number)
  totalTransactions: number;
}

export class InterestCalculationDto {
  @IsString()
  memberCode: string;

  @IsDateString()
  fromDate: string;

  @IsDateString()
  toDate: string;

  @Type(() => Number)
  @IsOptional()
  @IsNumber()
  interestRate?: number;
}

export class InterestPaymentDto {
  @IsString()
  memberCode: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999999.99)
  interestAmount: number;

  @IsDateString()
  paymentDate: string;

  @IsOptional()
  @IsString()
  narration?: string;
}
