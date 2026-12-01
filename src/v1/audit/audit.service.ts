import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { Request } from 'express';
import { SupabaseService } from '../../supabase/supabase.service';
import { AccessService } from '../common/authz/access.service';
import { isStaffEmail } from '../common/owner-filter.helper';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import type { Json } from '../../../database.types';
import type { AuditMetadata } from './audit.decorator';
import { redactForAudit } from './audit-redaction';
import { getRequestContext, type RequestContext } from './request-context';

export type AuditOutcome = 'success' | 'denied' | 'failed';

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 401 / 403 / 429 mean "not allowed"; anything else that throws is a failure. */
export function outcomeForStatus(status: number): AuditOutcome {
  return status === 401 || status === 403 || status === 429
    ? 'denied'
    : 'failed';
}

export interface HttpAuditInput {
  context: RequestContext;
  req: Request;
  meta: AuditMetadata | undefined;
  outcome: AuditOutcome;
  statusCode: number;
  result?: unknown;
  error?: unknown;
}

/** One page of a search: rows newest first, plus the cursor for the next page. */
export interface AuditPage<T> {
  items: T[];
  next: { before_at: string; before_id: number } | null;
}

export interface AuditCursor {
  beforeAt?: string;
  beforeId?: number;
  limit?: number;
}

type Row = Record<string, unknown> & { occurred_at: string; id: number };

function pick(source: unknown, path: string | undefined): unknown {
  if (!path) return undefined;
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        value && typeof value === 'object'
          ? (value as Record<string, unknown>)[key]
          : undefined,
      source,
    );
}

function asText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asInteger(value: unknown): number | null {
  const text = asText(value);
  return text && /^\d+$/.test(text) ? Number(text) : null;
}

function errorMessage(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof Error) return error.message.slice(0, 500);
  const text = typeof error === 'string' ? error : JSON.stringify(error);
  return (text ?? '').slice(0, 500);
}

/**
 * Writes and reads the audit log (supabase/updates/045_audit_log.sql).
 * Writing never throws: a lost audit event is logged, the user's request still
 * succeeds — the database trigger has already recorded every changed row.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly accessService: AccessService,
  ) {}

  async recordHttp(input: HttpAuditInput): Promise<void> {
    try {
      await this.record(await this.buildHttpEvent(input));
    } catch (error) {
      this.logger.error(
        `Audit event not recorded (${input.meta?.action ?? input.req.method} ${input.req.originalUrl}): ${errorMessage(error)}`,
      );
    }
  }

  /**
   * For AllExceptionsFilter: a POST / PUT / PATCH / DELETE that failed before
   * the interceptor ran (a guard refused it, or it was throttled). Requests the
   * interceptor already recorded are skipped.
   */
  async recordRejected(
    req: Request,
    status: number,
    error: unknown,
  ): Promise<void> {
    const context = getRequestContext();
    if (
      !context ||
      context.auditRecorded ||
      !MUTATING_METHODS.has(req.method)
    ) {
      return;
    }
    context.auditRecorded = true;
    await this.recordHttp({
      context,
      req,
      meta: undefined,
      outcome: outcomeForStatus(status),
      statusCode: status,
      error,
    });
  }

  private async record(event: Record<string, unknown>): Promise<void> {
    const { error } = await this.supabaseService
      .getClient()
      .rpc('audit_record_event', { p_event: event as Json });
    if (error) throw new Error(error.message);
  }

  private async buildHttpEvent({
    context,
    req,
    meta,
    outcome,
    statusCode,
    result,
    error,
  }: HttpAuditInput): Promise<Record<string, unknown>> {
    const note = context.annotation;
    const user = (req as Request & { user?: AuthenticatedUser }).user;
    const params = (req.params ?? {}) as Record<string, unknown>;
    const body = (req.body ?? {}) as Record<string, unknown>;

    const actorUserId = user?.sub ?? note.actorUserId ?? null;
    const actorEmail = user?.email ?? note.actorEmail ?? null;
    const actorType =
      meta?.actorType ??
      (actorUserId || actorEmail
        ? (user?.isStaff ?? isStaffEmail(actorEmail))
          ? 'staff'
          : 'user'
        : 'anonymous');

    const targetType = note.targetType ?? meta?.targetType ?? null;
    const targetId =
      note.targetId ??
      asText(params[meta?.targetParam ?? 'id']) ??
      asText(pick(result, meta?.resultId)) ??
      null;
    const devEui =
      note.devEui ??
      asText(params.dev_eui) ??
      asText(params.devEui) ??
      asText(body.dev_eui) ??
      asText(body.devEui) ??
      (targetType === 'device' ? targetId : null);
    const locationId =
      note.locationId ??
      asInteger(params.location_id) ??
      asInteger(params.locationId) ??
      asInteger(body.location_id) ??
      asInteger(body.locationId) ??
      (targetType === 'location' ? asInteger(targetId) : null);

    const details: Record<string, unknown> = {};
    if (Object.keys(params).length) details.params = redactForAudit(params);
    if (req.query && Object.keys(req.query).length) {
      details.query = redactForAudit(req.query);
    }
    if (req.method !== 'GET' && body && Object.keys(body).length) {
      details.body = redactForAudit(body);
    }
    const message = errorMessage(error);
    if (message) details.error = message;
    if (context.vercelId) details.vercel_id = context.vercelId;
    if (note.details) Object.assign(details, redactForAudit(note.details));

    return {
      source: 'api',
      request_id: context.requestId,
      session_id: user?.sessionId ?? note.sessionId ?? null,
      actor_type: actorType,
      actor_user_id: actorUserId,
      actor_email: actorEmail,
      org_id: note.orgId ?? (await this.resolveOrgId(user, actorUserId)),
      action:
        meta?.action ?? `${req.method.toLowerCase()} ${this.routeOf(req)}`,
      outcome: note.outcome ?? outcome,
      http_method: req.method,
      route: this.routeOf(req),
      status_code: statusCode,
      target_type: targetType,
      target_id: targetId,
      dev_eui: devEui,
      location_id: locationId,
      client: context.client,
      ip: context.ip,
      user_agent: context.userAgent,
      details: Object.keys(details).length ? details : null,
      duration_ms: Date.now() - context.startedAt,
    };
  }

  /** Route pattern (`/v1/reports/:id`), never the concrete URL with ids. */
  private routeOf(req: Request): string {
    const pattern = (req.route as { path?: unknown } | undefined)?.path;
    return typeof pattern === 'string'
      ? `${req.baseUrl ?? ''}${pattern}`
      : req.path;
  }

  /** The actor's own organization (their one full membership, else a guest seat). */
  private async resolveOrgId(
    user: AuthenticatedUser | undefined,
    actorUserId: string | null,
  ): Promise<string | null> {
    try {
      if (user) {
        const ctx = await this.accessService.getOrgContext(user);
        return ctx.org?.id ?? ctx.guestOrgIds[0] ?? null;
      }
      if (!actorUserId) return null;
      const { data } = await this.supabaseService
        .getClient()
        .from('organization_members')
        .select('org_id, role')
        .eq('user_id', actorUserId)
        .eq('status', 'active');
      const rows = (data ?? []) as { org_id: string; role: string }[];
      return (
        (rows.find((row) => row.role !== 'guest') ?? rows[0])?.org_id ?? null
      );
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Reading (staff only; the controller enforces that)
  // ---------------------------------------------------------------------------

  searchEvents(filters: Record<string, unknown>, cursor: AuditCursor) {
    return this.search('audit_search_events', filters, cursor);
  }

  searchRowChanges(filters: Record<string, unknown>, cursor: AuditCursor) {
    return this.search('audit_search_row_changes', filters, cursor);
  }

  /** Everything one request did: its action event(s) and every row it changed. */
  async requestTrail(requestId: string) {
    const [events, rowChanges] = await Promise.all([
      this.searchEvents({ request_id: requestId }, { limit: 50 }),
      this.searchRowChanges({ request_id: requestId }, { limit: 1000 }),
    ]);
    return { events: events.items, row_changes: rowChanges.items };
  }

  private async search(
    fn: 'audit_search_events' | 'audit_search_row_changes',
    filters: Record<string, unknown>,
    cursor: AuditCursor,
  ): Promise<AuditPage<Row>> {
    const limit = Math.min(Math.max(cursor.limit ?? 100, 1), 1000);
    const cleaned = Object.fromEntries(
      Object.entries(filters).filter(
        ([, value]) => value !== undefined && value !== null && value !== '',
      ),
    );
    const { data, error } = (await this.supabaseService.getClient().rpc(fn, {
      p_filters: cleaned as Json,
      p_before_at: cursor.beforeAt,
      p_before_id: cursor.beforeId,
      p_limit: limit,
    })) as { data: unknown; error: { message: string } | null };
    if (error) {
      this.logger.error(`${fn} failed: ${error.message}`);
      throw new InternalServerErrorException('Failed to read the audit log');
    }
    const items = (Array.isArray(data) ? data : []) as Row[];
    const last = items.at(-1);
    return {
      items,
      next:
        items.length === limit && last
          ? { before_at: last.occurred_at, before_id: last.id }
          : null,
    };
  }
}
