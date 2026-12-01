import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { StaffGuard } from '../auth/guards/staff.guard';
import { Audit } from './audit.decorator';
import { AuditService } from './audit.service';
import {
  AuditEventsQueryDto,
  AuditRowChangesQueryDto,
} from './dto/audit-query.dto';

const SESSION_REFRESH = 'supabase.token_refreshed';
/** Byte order mark, so Excel opens Japanese text correctly. */
const BOM = '\uFEFF';
const EXPORT_MAX_ROWS = 10_000;
const CSV_COLUMNS = [
  'occurred_at',
  'action',
  'outcome',
  'actor_type',
  'actor_email',
  'actor_user_id',
  'org_id',
  'target_type',
  'target_id',
  'dev_eui',
  'location_id',
  'client',
  'ip',
  'user_agent',
  'http_method',
  'route',
  'status_code',
  'source',
  'request_id',
  'details',
] as const;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Splits a query DTO into search filters and the page cursor. */
function splitQuery<
  T extends { before_at?: string; before_id?: number; limit?: number },
>(query: T) {
  const { before_at, before_id, limit, ...filters } = query;
  return {
    filters: filters as Record<string, unknown>,
    cursor: { beforeAt: before_at, beforeId: before_id, limit },
  };
}

function eventFilters(
  query: Omit<AuditEventsQueryDto, 'before_at' | 'before_id' | 'limit'>,
) {
  const { include_session_refresh, ...filters } = query;
  return {
    ...filters,
    exclude_actions:
      include_session_refresh || query.action === SESSION_REFRESH
        ? undefined
        : [SESSION_REFRESH],
  };
}

/** The audit log, for CropWatch staff only (supabase/updates/045_audit_log.sql). */
@Controller({ path: 'admin/audit', version: '1' })
@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@UseGuards(JwtAuthGuard, StaffGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get('events')
  @ApiOperation({ summary: 'Search audit events: logins and actions (staff)' })
  searchEvents(@Query() query: AuditEventsQueryDto) {
    const { filters, cursor } = splitQuery(query);
    return this.auditService.searchEvents(eventFilters(filters), cursor);
  }

  @Get('row-changes')
  @ApiOperation({ summary: 'Search database row changes (staff)' })
  searchRowChanges(@Query() query: AuditRowChangesQueryDto) {
    const { filters, cursor } = splitQuery(query);
    return this.auditService.searchRowChanges(filters, cursor);
  }

  @Get('requests/:requestId')
  @ApiOperation({
    summary: 'One request: its audit event and every row it changed (staff)',
  })
  requestTrail(@Param('requestId', new ParseUUIDPipe()) requestId: string) {
    return this.auditService.requestTrail(requestId);
  }

  @Get('events/export')
  @Audit('audit.export', { targetType: 'audit_log' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="audit-events.csv"')
  @ApiOperation({
    summary: `Export matching audit events as CSV, up to ${EXPORT_MAX_ROWS} rows (staff)`,
  })
  async exportEvents(@Query() query: AuditEventsQueryDto): Promise<string> {
    const { filters } = splitQuery(query);
    const lines = [CSV_COLUMNS.join(',')];
    let cursor: { beforeAt?: string; beforeId?: number; limit: number } = {
      limit: 500,
    };
    while (lines.length <= EXPORT_MAX_ROWS) {
      const page = await this.auditService.searchEvents(
        eventFilters(filters),
        cursor,
      );
      for (const row of page.items) {
        lines.push(CSV_COLUMNS.map((column) => csvCell(row[column])).join(','));
      }
      if (!page.next) break;
      cursor = {
        beforeAt: page.next.before_at,
        beforeId: page.next.before_id,
        limit: 500,
      };
    }
    return `${BOM}${lines.slice(0, EXPORT_MAX_ROWS + 1).join('\r\n')}\r\n`;
  }
}
