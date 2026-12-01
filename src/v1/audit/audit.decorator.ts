import { SetMetadata } from '@nestjs/common';

export const AUDIT_METADATA = 'cw:audit';

export interface AuditOptions {
  /** What the action is about, e.g. 'device', 'report_template'. */
  targetType?: string;
  /** Route param holding the target id (default: `id`, when present). */
  targetParam?: string;
  /** Dot path into the handler's return value for the id of a created thing. */
  resultId?: string;
  /** Who calls this route: a signed webhook or a machine, not a person. */
  actorType?: 'webhook' | 'service';
}

export interface AuditMetadata extends AuditOptions {
  action?: string;
  /** Set by {@link NoAudit}: the route is deliberately not recorded. */
  skipReason?: string;
}

/**
 * Names the action a route performs in the audit log (`<thing>.<verb>`).
 * Every POST / PUT / PATCH / DELETE route must carry @Audit or @NoAudit
 * (audit-coverage.spec.ts fails the build otherwise). On a GET it marks an
 * export or download, which is recorded too.
 */
export const Audit = (action: string, options: AuditOptions = {}) =>
  SetMetadata(AUDIT_METADATA, { action, ...options } satisfies AuditMetadata);

/** A mutating route that is deliberately not recorded; say why. */
export const NoAudit = (reason: string) =>
  SetMetadata(AUDIT_METADATA, { skipReason: reason } satisfies AuditMetadata);
