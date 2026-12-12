import { Type, Transform } from 'class-transformer';
import { IsString, IsOptional, IsNumber, IsBoolean } from 'class-validator';

export class TrackPageVisitDto {
  @IsString()
  session_id: string;

  @IsOptional()
  @IsString()
  page_name?: string;

  @IsOptional()
  @IsString()
  window_title?: string;

  @IsOptional()
  @IsString()
  route_path?: string;

  @IsOptional()
  @IsString()
  component_name?: string;

  @Type(() => Number)
  @IsOptional()
  @IsNumber()
  page_load_time_ms?: number;

  @IsOptional()
  @IsString()
  referrer_page?: string;
}

export class EndPageVisitDto {
  @IsString()
  session_id: string;

  @IsString()
  page_name: string;

  @Type(() => Number)
  @IsOptional()
  @IsNumber()
  duration_seconds?: number;

  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value), { toClassOnly: true })
  @IsOptional()
  @IsBoolean()
  is_bounce?: boolean;

  @Type(() => Number)
  @IsOptional()
  @IsNumber()
  scroll_depth_percentage?: number;

  @Type(() => Number)
  @IsOptional()
  @IsNumber()
  interactions_count?: number;
}