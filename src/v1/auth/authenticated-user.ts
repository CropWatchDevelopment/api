/**
 * The authenticated caller, as attached to `request.user` by
 * {@link SupabaseStrategy.validate}. This is the only shape services
 * should accept — never the raw JWT payload.
 */
export interface AuthenticatedUser {
  /** Supabase user id (JWT `sub` claim, UUID). */
  sub: string;
  /** Caller email, trimmed and lowercased; null when the token has none. */
  email: string | null;
  /**
   * True when the caller is CropWatch staff ({@link hasStaffRole}). Single
   * source of truth for global access, computed once at token validation.
   */
  isStaff: boolean;
  /** Supabase Auth session id (JWT `session_id`), recorded in the audit log. */
  sessionId?: string;
}

/**
 * Whether an account is CropWatch staff: its `app_metadata.role` is `staff`.
 * Supabase copies app_metadata into the access token, and only the service role
 * can write it, so nobody can give themselves the role. Never decide this from
 * an email address or `user_metadata`: those are the user's own to change.
 * docs/permission-model.md says how to grant and revoke the role.
 */
export function hasStaffRole(appMetadata: unknown): boolean {
  return (
    (appMetadata as { role?: unknown } | null | undefined)?.role === 'staff'
  );
}
