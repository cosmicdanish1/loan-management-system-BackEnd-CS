import { Type } from 'class-transformer';
import { IsString, IsNumber, IsOptional, MaxLength, IsNotEmpty, Min, Max, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateDesignationDto {
    @ApiProperty({ description: 'Unique designation code', maxLength: 20 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(20)
    @Matches(/^[^<>]*$/, { message: 'must not contain < or >' })
    code: string;

    @ApiProperty({ description: 'Name of the designation', maxLength: 100 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    @Matches(/^[^<>]*$/, { message: 'must not contain < or >' })
    name: string;

    @Type(() => Number)
    @ApiPropertyOptional({ description: 'Hierarchy level of the designation' })
    @IsOptional()
    @IsNumber()
    @Min(0)
    @Max(32767, { message: 'level must be 32767 or less' }) // ES-1119: a clear 400 instead of a database error
    level?: number;
}

export class UpdateDesignationDto {
    // ES-959: older screens send the code in the body as well. The code in the URL is the one that counts; a different
    // code in the body is refused by the controller, the same one is ignored.
    @ApiPropertyOptional({ description: 'Same as the code in the URL (ignored); a different code is refused', maxLength: 20 })
    @IsOptional()
    @IsString()
    @MaxLength(20)
    code?: string;

    @ApiPropertyOptional({ description: 'Name of the designation', maxLength: 100 })
    @IsOptional()
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    @Matches(/^[^<>]*$/, { message: 'must not contain < or >' })
    name?: string;

    @Type(() => Number)
    @ApiPropertyOptional({ description: 'Hierarchy level of the designation' })
    @IsOptional()
    @IsNumber()
    @Min(0)
    @Max(32767, { message: 'level must be 32767 or less' }) // ES-1119: a clear 400 instead of a database error
    level?: number;
}
