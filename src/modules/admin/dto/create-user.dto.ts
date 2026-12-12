import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsEmail,
  MinLength,
  IsEnum,
  IsOptional,
  IsArray,
  IsBoolean,
  IsInt, ArrayMaxSize, MaxLength, Matches } from 'class-validator';
import { NewPassword } from '../../shared/utils/password-policy';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';

export class CreateUserDto {
  @ApiProperty({
    description: 'Unique username for the user',
    example: 'john_doe',
  })
  @IsString()
  @IsNotEmpty()
  username: string;

  @ApiProperty({
    description: 'User email address',
    example: 'john.doe@example.com',
  })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({
    description: 'User password',
    example: 'securePassword123',
    minLength: 6,
  })
  @NewPassword() // ES-660: the same rule the person must follow when they change it themselves
  password: string;

  @ApiProperty({
    description: 'User first name',
    example: 'John',
  })
  @MaxLength(50, { message: "First name can be at most 50 characters." })
  @Matches(/\S/, { message: "First name cannot be blank." })
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @ApiProperty({
    description: 'User last name',
    example: 'Doe',
  })
  @MaxLength(50, { message: "Last name can be at most 50 characters." })
  @Matches(/\S/, { message: "Last name cannot be blank." })
  @IsString()
  @IsNotEmpty()
  lastName: string;

  @ApiProperty({
    description: 'User role in the system',
    enum: UserRole,
    example: UserRole.DATA_OPERATOR,
  })
  @IsEnum(UserRole)
  role: UserRole;

  @ApiProperty({
    description: 'User permissions array',
    enum: UserPermission,
    isArray: true,
    required: false,
  })
  @IsArray()
  @ArrayMaxSize(200)
  @IsEnum(UserPermission, { each: true })
  @IsOptional()
  permissions?: UserPermission[];

  @ApiProperty({
    description: 'Whether the user account is active',
    example: true,
    default: true,
  })
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsBoolean()
  @IsOptional()
  isActive?: boolean = true;

  @ApiProperty({
    description: 'User avatar/profile photo URL',
    example: '/uploads/avatars/user-1.jpg',
    required: false,
  })
  @MaxLength(700000, { message: "The profile photo is too large (500 KB at most)." }) // ES-790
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
    description: "The window rights (menumaster ids) this user starts with; without it the level's default rights are used",
    required: false,
    type: [Number],
  })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @IsOptional()
  menuIds?: number[];
}
