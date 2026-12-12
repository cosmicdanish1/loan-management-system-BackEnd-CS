import { IsString, IsBoolean, IsArray, ValidateNested, IsOptional, IsInt, IsNotEmpty } from 'class-validator';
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
    rowPos: number;

    @Type(() => Number)
    @IsInt()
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
    templateName: string;

    @IsString()
    @IsNotEmpty()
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
