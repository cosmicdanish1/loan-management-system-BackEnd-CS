import { IsDateString, IsNotEmpty, IsBoolean } from 'class-validator';
import { Transform } from 'class-transformer';

// ES-931: read the value as it was sent (implicit conversion turns the text "false" into true before @Transform runs)
const flag = ({ obj, key }: { obj: any; key: string }) => obj[key] === true || String(obj[key]).toLowerCase() === 'true';

export class FinancialSummaryDto {
    @IsDateString()
    @IsNotEmpty()
    fromDate: string; // e.g., '2015-04-01'

    @IsDateString()
    @IsNotEmpty()
    toDate: string; // e.g., '2016-03-31'

    @IsBoolean()
    @Transform(flag)
    includeOpBal: boolean; // Include opening balance

    @IsBoolean()
    @Transform(flag)
    hideZeroClosing: boolean; // Suppress accounts with zero closing balance

    @IsBoolean()
    @Transform(flag)
    hideZeroTrans: boolean; // Suppress accounts with zero transaction activity
}
