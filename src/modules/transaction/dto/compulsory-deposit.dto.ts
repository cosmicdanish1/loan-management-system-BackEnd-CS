import { IsString, IsNumber, IsArray, ValidateNested, IsOptional , Min, Max, ArrayMaxSize} from 'class-validator';
import { Type } from 'class-transformer';

export class CDDistributionItemDto {
    @IsNumber()
    memberNo: number;

    @IsString()
    memberName: string;

    @IsNumber({ maxDecimalPlaces: 2 })
    @Min(-99999999999.99)
    @Max(99999999999.99)
    currentBalance: number;

    @IsNumber({ maxDecimalPlaces: 2 })
    @Min(0)
    @Max(99999999999.99)
    postAmount: number;
}

export class PostCDTransactionDto {
    @IsString()
    incomeHeadCode: string;

    @IsNumber({ maxDecimalPlaces: 2 })
    @Min(0)
    @Max(99999999999.99)
    totalAmount: number;

    @IsArray()
    @ArrayMaxSize(50000)
    @ValidateNested({ each: true })
    @Type(() => CDDistributionItemDto)
    distributions: CDDistributionItemDto[];

    @IsOptional()
    @IsString()
    narration?: string;
}

export class CDMemberSummaryDto {
    memberNo: number;
    memberName: string;
    currentBalance: number;
}
