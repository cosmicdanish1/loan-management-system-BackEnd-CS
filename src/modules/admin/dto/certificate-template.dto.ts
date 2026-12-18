import { IsString, IsBoolean, IsArray, ValidateNested, IsOptional, IsInt, IsNotEmpty, MaxLength, Min, Max, Matches } from 'class-validator';
import { Type, Transform } from 'class-transformer';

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
    @Matches(/^[A-Za-z0-9_ -]+$/, { message: 'accountType may contain letters, digits, space, - and _ only' })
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
