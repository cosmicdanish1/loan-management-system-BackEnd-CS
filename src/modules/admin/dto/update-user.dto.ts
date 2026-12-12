import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsEmail,
  IsEnum,
  IsOptional,
  IsArray,
  IsBoolean,
  IsInt,
  MinLength,
  MaxLength,
  Matches,
} from 'class-validator';
import { NewPassword } from '../../shared/utils/password-policy';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';

export class UpdateUserDto {
  @ApiProperty({
    description: 'Unique username for the user',
    example: 'john_doe',
    required: false,
  })
  @IsString()
  @IsOptional()
  username?: string;

  @ApiProperty({
    description: 'User password',
    example: 'newSecurePassword123',
    minLength: 6,
    required: false,
  })
  @IsOptional()
  @NewPassword() // ES-660
  password?: string;
  @ApiProperty({
    description: 'User email address',
    example: 'john.doe@example.com',
    required: false,
  })
  @IsEmail()
  @IsOptional()
  email?: string;

  @ApiProperty({
    description: 'User first name',
    example: 'John',
    required: false,
  })
  @MaxLength(50, { message: "First name can be at most 50 characters." })
  @Matches(/\S/, { message: "First name cannot be blank." })
  @IsString()
  @IsOptional()
  firstName?: string;

  @ApiProperty({
    description: 'User last name',
    example: 'Doe',
    required: false,
  })
  @MaxLength(50, { message: "Last name can be at most 50 characters." })
  @Matches(/\S/, { message: "Last name cannot be blank." })
  @IsString()
  @IsOptional()
  lastName?: string;

  @ApiProperty({
    description: 'User role in the system',
    enum: UserRole,
    example: UserRole.DATA_OPERATOR,
    required: false,
  })
  @IsEnum(UserRole)
  @IsOptional()
  role?: UserRole;

  @ApiProperty({
    description: 'User permissions array',
    enum: UserPermission,
    isArray: true,
    required: false,
  })
  @IsArray()
  @IsEnum(UserPermission, { each: true })
  @IsOptional()
  permissions?: UserPermission[];

  @ApiProperty({
    description: 'Whether the user account is active',
    example: true,
    required: false,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiProperty({
    description: 'User avatar/profile photo (URL or data URI)',
    required: false,
  })
  // ES-790: a profile photo is a small picture; 700,000 characters is about 500 KB once encoded
  @MaxLength(700000, { message: "The profile photo is too large (500 KB at most)." })
  @IsString()
  @IsOptional()
  avatar?: string;

  @ApiProperty({
    description: 'Whether the user is authorized to pass (verify) transactions',
    example: false,
    required: false,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  allowPassTransactions?: boolean;

  @ApiProperty({
    description: "The user's own window rights (menumaster ids); replaces the current ones",
    required: false,
    type: [Number],
  })
  @IsArray()
  @IsInt({ each: true })
  @IsOptional()
  menuIds?: number[];
}
