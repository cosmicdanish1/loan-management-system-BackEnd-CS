import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsDateString, MaxLength } from 'class-validator';

export class UserActivityDto {
  @ApiProperty({
    description: 'Activity type',
    example: 'LOGIN',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  activityType: string;

  @ApiProperty({
    description: 'Activity description',
    example: 'User logged in successfully',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  description: string;

  @ApiProperty({
    description: 'IP address of the user',
    example: '192.168.1.1',
    required: false,
  })
  @IsString()
  @IsOptional()
  ipAddress?: string;

  @ApiProperty({
    description: 'User agent string',
    example: 'Mozilla/5.0...',
    required: false,
  })
  @IsString()
  @IsOptional()
  userAgent?: string;
}

export class UserActivityResponseDto {
  @Type(() => Number)
  @ApiProperty()
  id: number;

  @Type(() => Number)
  @ApiProperty()
  userId: number;

  @ApiProperty()
  activityType: string;

  @ApiProperty()
  description: string;

  @ApiProperty()
  ipAddress?: string;

  @ApiProperty()
  userAgent?: string;

  @Type(() => Date)
  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  user?: {
    id: number;
    username: string;
    firstName: string;
    lastName: string;
  };
}
