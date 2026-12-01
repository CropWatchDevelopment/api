import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }) =>
  value === true || value === 'true' || value === '1';

/** Keyset paging shared by both searches (newest first). */
class AuditPageQueryDto {
  @ApiPropertyOptional({
    description: 'From the previous page: next.before_at',
  })
  @IsOptional()
  @IsISO8601()
  before_at?: string;

  @ApiPropertyOptional({
    description: 'From the previous page: next.before_id',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before_id?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 500, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;

  @ApiPropertyOptional({ description: 'Inclusive start (ISO 8601)' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'Exclusive end (ISO 8601)' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  request_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  actor_user_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  org_id?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^[0-9a-fA-F]{16}$/)
  dev_eui?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  location_id?: number;

  @ApiPropertyOptional({ description: 'api, supabase-auth, sql-ops, …' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;
}

export class AuditEventsQueryDto extends AuditPageQueryDto {
  @ApiPropertyOptional({ description: 'Part of the actor email' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  actor_email?: string;

  @ApiPropertyOptional({
    enum: ['user', 'staff', 'service', 'webhook', 'system', 'anonymous'],
  })
  @IsOptional()
  @IsIn(['user', 'staff', 'service', 'webhook', 'system', 'anonymous'])
  actor_type?: string;

  @ApiPropertyOptional({
    description: 'Action or action prefix, e.g. "report_template." ',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  action?: string;

  @ApiPropertyOptional({ enum: ['success', 'denied', 'failed'] })
  @IsOptional()
  @IsIn(['success', 'denied', 'failed'])
  outcome?: string;

  @ApiPropertyOptional({ description: 'web, android, widget, api' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  client?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  target_type?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(128)
  target_id?: string;

  @ApiPropertyOptional({
    description: 'Include supabase.token_refreshed (session keep-alive) rows',
  })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_session_refresh?: boolean;
}

export class AuditRowChangesQueryDto extends AuditPageQueryDto {
  @ApiPropertyOptional({ description: 'e.g. cw_report_template_alert_points' })
  @IsOptional()
  @Matches(/^[a-z_][a-z0-9_]{0,62}$/)
  table_name?: string;

  @ApiPropertyOptional({ enum: ['INSERT', 'UPDATE', 'DELETE'] })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsIn(['INSERT', 'UPDATE', 'DELETE'])
  op?: string;

  @ApiPropertyOptional({ description: 'Report or rule template id' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  template_id?: number;

  @ApiPropertyOptional({
    description: 'Only changes made outside the API (no request id)',
  })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  without_request?: boolean;
}
