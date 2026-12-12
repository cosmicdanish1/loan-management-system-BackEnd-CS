import { IsString, IsNumber, IsArray, ValidateNested, IsOptional, IsEnum , Min, Max, ArrayMaxSize} from 'class-validator';
import { Type } from 'class-transformer';

export class JournalRowDto {
    @Type(() => Number)
    @IsOptional()
    @IsNumber()
    mbno?: number;

    @IsOptional()
    @IsString()
    code?: string;

    // ES-986: money columns hold numeric(19,4); an absurd amount (1e15) reached the database and came back as a generic error
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 2 })
    @Min(0)
    @Max(99999999999.99)
    debit: number;

    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 2 })
    @Min(0)
    @Max(99999999999.99)
    credit: number;

    @IsOptional()
    @IsString()
    narration?: string;

    @IsOptional()
    @IsString()
    rdSdSrNo?: string;
}

export class CreateJournalVoucherDto {
    @IsEnum(['headToHead', 'memberToMember'])
    transferType: 'headToHead' | 'memberToMember';

    @IsString()
    narration: string;

    @IsOptional()
    @IsString()
    chequeNo?: string;

    @IsArray()
    @ArrayMaxSize(1000)
    @ValidateNested({ each: true })
    @Type(() => JournalRowDto)
    rows: JournalRowDto[];
}
