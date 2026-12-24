import { IsString, IsBoolean, IsArray, ValidateNested, IsOptional, IsInt, IsNotEmpty, MaxLength, Min, Max, IsIn } from 'class-validator';
import { Type, Transform } from 'class-transformer';

/** The account types the certificate settings window offers. */
export const CERTIFICATE_ACCOUNT_TYPES = ['FIXED_DEPOSIT', 'RECURRING_DEPOSIT', 'SHARE'];

export class CertificateFieldDto {
    @Type(() => Number)
    @IsOptional()
    @IsInt()
    id?: number;

    @IsString()
    @IsNotEmpty()
    label: string;

    @IsString()
    @IsNotEmpty()
    dataKey: string;

    @Type(() => Number)
    @IsInt()
    @Min(0)
    @Max(1000)
    rowPos: number;

    @Type(() => Number)
    @IsInt()
    @Min(0)
    @Max(1000)
    colPos: number;

    @Type(() => Number)
    @IsInt()
    @IsOptional()
    length: number;

    @IsString()
    @IsOptional()
    transformMode: string;

    @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
    @IsBoolean()
    @IsOptional()
    isVisible: boolean;
}

export class CreateCertificateTemplateDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(50) // ES-1119: the column is varchar(50)
    templateName: string;

    @IsString()
    @IsNotEmpty()
    @MaxLength(20)
    @IsIn(CERTIFICATE_ACCOUNT_TYPES, { message: `accountType must be one of: ${CERTIFICATE_ACCOUNT_TYPES.join(', ')}` }) // ES-1119
    accountType: string;

    @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
    @IsBoolean()
    @IsOptional()
    isDefault: boolean;

    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => CertificateFieldDto)
    fields: CertificateFieldDto[];
}

export class UpdateCertificateTemplateDto extends CreateCertificateTemplateDto { }
