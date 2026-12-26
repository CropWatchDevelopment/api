-- =============================================================================
-- 050_staff_role.sql
-- =============================================================================
-- Staff is a role on the account: auth.users.raw_app_meta_data ->> 'role' =
-- 'staff'. Supabase puts it in the access token as app_metadata.role, and the
-- API reads it there (hasStaffRole in src/v1/auth/authenticated-user.ts). Users
-- cannot write app_metadata, only the database owner and the service role can.
--
--  A) audit.set_staff(email, true | false) grants or revokes the role for one
--     account and records it in audit.events as staff.grant / staff.revoke.
--     Only the SQL editor's role (postgres) can run it.
--  B) audit.copy_auth_events() labels staff by the role too.
--
-- This file makes nobody staff. After running it, run this once per staff
-- account, in the SQL editor only (this repo is public, so no addresses here):
--
--   SELECT audit.set_staff('name@example.com', true);
--
-- WHEN: both steps before deploying the API that reads the role. Until then the
-- live API ignores it, so running this early is safe. After that deploy, an
-- account without the role is an ordinary user. A token issued before the grant
-- does not carry the role: sign out and in, or wait up to an hour.
--
-- Requires 045. Re-runnable. Re-running 045 restores its older copy of B, so run
-- this file again after it.
-- =============================================================================

BEGIN;

-- A) audit.set_staff ----------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.set_staff(p_email text, p_staff boolean) RETURNS text
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    v_ids uuid[];
BEGIN
    -- An unconfirmed address proves nothing about who owns the account.
    SELECT array_agg(u.id) INTO v_ids
      FROM auth.users u
     WHERE lower(u.email) = lower(btrim(p_email))
       AND u.deleted_at IS NULL
       AND (u.email_confirmed_at IS NOT NULL OR NOT p_staff);
    IF p_staff IS NULL OR COALESCE(cardinality(v_ids), 0) <> 1 THEN
        RAISE EXCEPTION 'Nothing changed: % matches % accounts, expected 1 (with a confirmed email to grant)',
            COALESCE(p_email, 'NULL'), COALESCE(cardinality(v_ids), 0);
    END IF;

    UPDATE auth.users
       SET raw_app_meta_data = CASE
               WHEN p_staff THEN COALESCE(raw_app_meta_data, '{}'::jsonb) || '{"role": "staff"}'::jsonb
               ELSE raw_app_meta_data - 'role'
           END
     WHERE id = v_ids[1];

    PERFORM public.audit_record_event(jsonb_build_object(
        'source', 'sql-ops',
        'actor_type', 'system',
        'action', CASE WHEN p_staff THEN 'staff.grant' ELSE 'staff.revoke' END,
        'target_type', 'user',
        'target_id', v_ids[1],
        'details', jsonb_build_object('email', lower(btrim(p_email)))));

    RETURN format('%s is %s staff', lower(btrim(p_email)), CASE WHEN p_staff THEN 'now' ELSE 'no longer' END);
END $$;

REVOKE ALL ON FUNCTION audit.set_staff(text, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- B) audit.copy_auth_events ---------------------------------------------------
-- As in 045; only the staff label changed. Rows already copied keep theirs.
CREATE OR REPLACE FUNCTION audit.copy_auth_events(p_limit integer DEFAULT 20000) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    v_since  timestamptz;
    v_max    timestamptz;
    v_copied integer;
BEGIN
    SELECT last_created_at - interval '10 minutes' INTO v_since FROM audit.auth_copy_state FOR UPDATE;

    WITH batch AS (
        SELECT e.id, e.created_at, e.ip_address, e.payload::jsonb AS p
          FROM auth.audit_log_entries e
         WHERE e.created_at > GREATEST(v_since, now() - audit.retention())
           AND COALESCE(e.payload ->> 'action', '') <> 'token_revoked'
         ORDER BY e.created_at
         LIMIT p_limit
    ), ins AS (
        INSERT INTO audit.events (
            occurred_at, source, source_ref, actor_type, actor_user_id, actor_email,
            org_id, action, outcome, ip, details)
        SELECT b.created_at,
               'supabase-auth',
               b.id::text,
               CASE WHEN EXISTS (SELECT 1 FROM auth.users u
                                  WHERE u.id = audit.try_uuid(b.p ->> 'actor_id')
                                    AND u.raw_app_meta_data ->> 'role' = 'staff') THEN 'staff'
                    WHEN audit.try_uuid(b.p ->> 'actor_id') IS NULL THEN 'anonymous'
                    ELSE 'user' END,
               audit.try_uuid(b.p ->> 'actor_id'),
               NULLIF(b.p ->> 'actor_username', ''),
               (SELECT m.org_id FROM public.organization_members m
                 WHERE m.user_id = audit.try_uuid(b.p ->> 'actor_id') AND m.status = 'active'
                 ORDER BY (m.role = 'guest'), m.created_at LIMIT 1),
               'supabase.' || COALESCE(NULLIF(b.p ->> 'action', ''), 'unknown'),
               'success',
               audit.try_inet(b.ip_address),
               jsonb_strip_nulls(jsonb_build_object('log_type', b.p -> 'log_type', 'traits', b.p -> 'traits'))
          FROM batch b
        ON CONFLICT (source, source_ref) WHERE source_ref IS NOT NULL DO NOTHING
        RETURNING 1
    )
    SELECT (SELECT count(*) FROM ins), (SELECT max(created_at) FROM batch) INTO v_copied, v_max;

    IF v_max IS NOT NULL THEN
        UPDATE audit.auth_copy_state SET last_created_at = GREATEST(last_created_at, v_max);
    END IF;
    RETURN v_copied;
END $$;

COMMIT;

-- -----------------------------------------------------------------------------
-- VERIFY (read-only): exactly the accounts you granted.
--   SELECT id, email, last_sign_in_at FROM auth.users
--    WHERE raw_app_meta_data ->> 'role' = 'staff' ORDER BY email;
--
-- ROLLBACK: revoke each account with audit.set_staff(email, false), then
--   DROP FUNCTION audit.set_staff(text, boolean);
--   and re-run the audit.copy_auth_events block of 045_audit_log.sql.
-- -----------------------------------------------------------------------------
