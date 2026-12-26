import { AsyncLocalStorage } from 'node:async_hooks';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthenticatedUser } from '../auth/authenticated-user';

/**
 * Extra facts a handler or service knows about the action it is performing,
 * merged into the audit event the interceptor writes when the request ends.
 * Example: the login endpoint has no `request.user`, so AuthService names the
 * person who signed in (or the email that failed) here.
 */
export interface AuditAnnotation {
  actorUserId?: string | null;
  actorEmail?: string | null;
  /** The actor holds the staff role. Leave unset for an unproven identity. */
  actorIsStaff?: boolean;
  sessionId?: string | null;
  orgId?: string | null;
  outcome?: 'success' | 'denied' | 'failed';
  targetType?: string | null;
  targetId?: string | null;
  devEui?: string | null;
  locationId?: number | null;
  details?: Record<string, unknown>;
}

/** One HTTP request, from the first middleware to the audit write. */
export interface RequestContext {
  /** Sent to the database (x-cw-request-id) and back to the caller (x-request-id). */
  requestId: string;
  startedAt: number;
  /** The real client: the browser's address for web-app calls (see the middleware). */
  ip: string | null;
  userAgent: string | null;
  /** web | android | widget | api (anything that did not say). */
  client: string;
  /** Vercel's own request id, for cross-referencing its logs. */
  vercelId: string | null;
  /** The Express request; Passport sets `user` on it after the middleware ran. */
  req: { user?: AuthenticatedUser };
  annotation: AuditAnnotation;
  /** Set once the request's audit event is written, so it is written only once. */
  auditRecorded?: boolean;
  /** The Supabase client carrying this request's actor headers (see SupabaseService). */
  dbClient?: { actorKey: string; client: SupabaseClient };
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T,
): T {
  return storage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Adds facts to the current request's audit event. No-op outside a request. */
export function annotateAudit(annotation: AuditAnnotation): void {
  const context = storage.getStore();
  if (!context) return;
  context.annotation = {
    ...context.annotation,
    ...annotation,
    details: annotation.details
      ? { ...context.annotation.details, ...annotation.details }
      : context.annotation.details,
  };
}

/**
 * HTTP header values must be visible ASCII. Emails nearly always are; anything
 * else is percent-encoded so a header can never make the database call fail.
 */
function headerSafe(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : encodeURIComponent(value);
}

/**
 * The headers every database call of this request carries. PostgREST exposes
 * them to SQL as current_setting('request.headers'); the audit trigger
 * (supabase/updates/045_audit_log.sql) reads them to name who changed a row.
 */
export function buildDbAuditHeaders(
  context: RequestContext | undefined,
): Record<string, string> {
  if (!context) return { 'x-cw-source': 'api-system' };

  const headers: Record<string, string> = {
    'x-cw-source': 'api',
    'x-cw-request-id': context.requestId,
  };
  const user = context.req.user;
  const actorId = user?.sub ?? context.annotation.actorUserId ?? null;
  const actorEmail = user?.email ?? context.annotation.actorEmail ?? null;
  if (actorId) headers['x-cw-actor-id'] = actorId;
  if (actorEmail) headers['x-cw-actor-email'] = headerSafe(actorEmail);
  return headers;
}
