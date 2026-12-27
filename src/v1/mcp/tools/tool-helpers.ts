import type { Request } from 'express';
import type { AuthenticatedUser } from '../../auth/authenticated-user';

// The MCP module applies JwtAuthGuard, which puts the AuthenticatedUser on
// `request.user`. Note: the Supabase client is the service-role client and
// bypasses RLS — authorization is enforced in the domain services (the same
// owner/staff scoping the REST controllers rely on).
export type AuthedRequest = Request & { user: AuthenticatedUser };

/** What every tool here is: it reads CropWatch data and changes nothing. */
export function readOnly(title: string) {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

/** Wraps a value as an MCP text result. Compact, because AIs pay per character. */
export function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

/** The fields that have a value. Sensor tables have a column for every sensor. */
export function withValues(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([, value]) =>
        value !== null &&
        value !== undefined &&
        !(Array.isArray(value) && value.length === 0),
    ),
  );
}

/** Whole minutes since a time, or null when there is none. */
export function minutesSince(time: string | null | undefined): number | null {
  const at = Date.parse(time ?? '');
  return Number.isNaN(at)
    ? null
    : Math.max(0, Math.round((Date.now() - at) / 60_000));
}
