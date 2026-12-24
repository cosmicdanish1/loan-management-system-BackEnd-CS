import { IsString, IsNotEmpty, IsBoolean, IsArray, ValidateNested, IsNumber, IsOptional, MaxLength, Min, Max, IsIn } from 'class-validator';
import { Type, Transform } from 'class-transformer';

/** The account types the passbook settings window offers. */
export const PASSBOOK_ACCOUNT_TYPES = ['Saving Bank - SE', 'Current Account', 'Recurring Deposit'];

export class PassbookFieldDto {
    @IsString()
    @IsNotEmpty()
    name: string;

    @Type(() => Number)
    @IsNumber()
    @Min(0)
    @Max(1000)
    rowPos: number;

    @Type(() => Number)
    @IsNumber()
    @Min(0)
    @Max(1000)
    colPos: number;

    @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
    @IsBoolean()
    @IsOptional()
    isVisible?: boolean;

    @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
    @IsBoolean()
    @IsOptional()
    isLabelVisible?: boolean;

    @IsString()
    @IsNotEmpty()
    fieldType: string;
}

export class PassbookPagePositionDto {
    @IsString()
    @IsOptional()
    bankFormat?: string;

    @Type(() => Number)
    @IsNumber()
    @IsOptional()
    totalPages?: number;

    @Type(() => Number)
    @IsNumber()
    @IsOptional()
    linesPerPage?: number;

    @Type(() => Number)
    @IsNumber()
    @IsOptional()
    lineStartNumber?: number;

    @Type(() => Number)
    @IsNumber()
    @IsOptional()
    incrementLevel?: number;
}

export class CreatePassbookTemplateDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(50) // ES-1119
    templateName: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(20)
    @IsIn(PASSBOOK_ACCOUNT_TYPES, { message: `accountType must be one of: ${PASSBOOK_ACCOUNT_TYPES.join(', ')}` }) // ES-1119
    accountType: string;

    @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
    @IsBoolean()
    @IsOptional()
    isDefault?: boolean;

    @ValidateNested()
    @Type(() => PassbookPagePositionDto)
    pageSettings: PassbookPagePositionDto;

    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => PassbookFieldDto)
    fields: PassbookFieldDto[];
}

export class UpdatePassbookTemplateDto extends CreatePassbookTemplateDto { }
