-- =============================================================================
-- 045_audit_log.sql
-- =============================================================================
-- Audit log: who did what, when, and to which device / location / organization.
--
-- Why: on 2026-11-24 two report templates lost their alert points. The edit was
-- reconstructable only from Supabase's edge logs (kept ~7 days, no user: the
-- API writes with the service-role key). This file keeps a permanent record.
--
-- Two tables in a new schema `audit` (not exposed to PostgREST):
--
--  A) audit.row_changes — one row per INSERT / UPDATE / DELETE on every
--     configuration and business table, written by an AFTER trigger in the same
--     transaction as the change (a change cannot happen without its record).
--     Who made it, in order of preference:
--       1. headers the API sends with each PostgREST call
--          (x-cw-request-id, x-cw-actor-id, x-cw-actor-email, x-cw-source),
--          read here from current_setting('request.headers');
--       2. an ops tag set by a SQL session:
--            SET LOCAL cw.actor = 'kevin'; SET LOCAL cw.reason = '<script>';
--       3. the database role and application_name.
--     UPDATE rows keep only the columns that changed (old and new values); an
--     update that changes nothing (or only ignored columns) is not recorded.
--     Secret columns are stored as a short sha256 fingerprint, never the value.
--
--  B) audit.events — one row per action: logins, logouts, failed logins and
--     every create / update / delete / export the API handles (written by the
--     API through public.audit_record_event), plus Supabase Auth's own record
--     (auth.audit_log_entries: sign-up, password reset, logout, token refresh —
--     the steps that do not pass through the API), copied every 5 minutes by
--     audit.copy_auth_events() as actions named 'supabase.<action>'.
--     API actions are named '<thing>.<verb>' (auth.login, report_template.update).
--
--  The two join on request_id: an API action lists exactly the rows it changed.
--
-- NOT audited (machine / telemetry data, very high volume): sensor tables,
-- cw_device_gateway, cw_device_status*, cw_device_activity_hourly, cw_relay_data,
-- cw_relay_reports, rule-engine state (cw_rule_state, cw_rule_trigger_log,
-- cw_rule_action_deliveries, cw_rule_schedule_runs, cw_rule_monthly_usage),
-- cw_ai_recommendations, ip_log, cw_line_link_nonces, profile_whats_new_seen.
-- cw_devices and cw_gateways are audited for their configuration columns only
-- (UPDATE OF ...): ingestion updates freshness / status hundreds of thousands
-- of times and never fires the trigger.
--
-- Append-only: anon / authenticated / service_role have no privileges on the
-- schema; rows are written only through SECURITY DEFINER functions; a guard
-- trigger refuses UPDATE, TRUNCATE, and DELETE of rows younger than the
-- retention (3 years). audit.prune() (pg_cron, daily) deletes older rows.
--
-- Failure policy: a bug in the row trigger raises a WARNING (Postgres log) and
-- lets the business write proceed — auditing must never break the product.
--
-- Re-runnable: CREATE ... IF NOT EXISTS / CREATE OR REPLACE (triggers too),
-- cron.schedule updates jobs by name, the auth backfill skips rows already copied.
--
-- Locks: CREATE OR REPLACE TRIGGER takes SHARE ROW EXCLUSIVE (blocks writes, not
-- reads) on each table until COMMIT, about a second. lock_timeout makes the
-- whole file roll back instead of queueing traffic behind a long transaction;
-- if it does, just run it again.
--
-- After running: patch database.types.ts (api) with the four public functions.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS audit;
REVOKE ALL ON SCHEMA audit FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.retention() RETURNS interval
    LANGUAGE sql IMMUTABLE AS $$ SELECT interval '3 years' $$;

CREATE OR REPLACE FUNCTION audit.try_uuid(p text) RETURNS uuid
    LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    RETURN NULLIF(btrim(p), '')::uuid;
EXCEPTION WHEN others THEN
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION audit.try_inet(p text) RETURNS inet
    LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    RETURN NULLIF(btrim(p), '')::inet;
EXCEPTION WHEN others THEN
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION audit.try_bigint(p text) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    RETURN NULLIF(btrim(p), '')::bigint;
EXCEPTION WHEN others THEN
    RETURN NULL;
END $$;

-- -----------------------------------------------------------------------------
-- A) audit.events
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit.events (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at   timestamptz NOT NULL DEFAULT now(),
    source        text NOT NULL,                 -- api | supabase-auth | <service>
    source_ref    text,                          -- idempotency key (e.g. auth entry id)
    request_id    uuid,
    session_id    uuid,
    actor_type    text NOT NULL
                  CHECK (actor_type IN ('user', 'staff', 'service', 'webhook', 'system', 'anonymous')),
    actor_user_id uuid,
    actor_email   text,                          -- as it was at the time
    org_id        uuid,
    action        text NOT NULL,                 -- e.g. report_template.update
    outcome       text NOT NULL DEFAULT 'success'
                  CHECK (outcome IN ('success', 'denied', 'failed')),
    http_method   text,
    route         text,                          -- route pattern, e.g. /v1/reports/:id
    status_code   integer,
    target_type   text,
    target_id     text,
    dev_eui       text,
    location_id   bigint,
    client        text,                          -- web | android | widget | api | ...
    ip            inet,
    user_agent    text,
    details       jsonb,                         -- request body (secrets removed) etc.
    duration_ms   integer
);

CREATE UNIQUE INDEX IF NOT EXISTS audit_events_source_ref_key
    ON audit.events (source, source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_time_idx    ON audit.events (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_events_actor_idx   ON audit.events (actor_user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_org_idx     ON audit.events (org_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_dev_idx     ON audit.events (dev_eui, occurred_at DESC) WHERE dev_eui IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_request_idx ON audit.events (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_action_idx  ON audit.events (action, occurred_at DESC);

-- -----------------------------------------------------------------------------
-- B) audit.row_changes
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit.row_changes (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    tx_id            bigint NOT NULL DEFAULT txid_current(),
    request_id       uuid,
    source           text NOT NULL,              -- api | sql-ops | sql | <service>
    actor_user_id    uuid,
    actor_email      text,
    actor_label      text,                       -- cw.actor for SQL sessions
    reason           text,                       -- cw.reason / x-cw-reason
    db_role          text,
    application_name text,
    table_name       text NOT NULL,
    op               text NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
    row_key          jsonb,                      -- primary key values
    org_id           uuid,
    dev_eui          text,
    location_id      bigint,
    template_id      bigint,                     -- report / rule template (see table_name)
    old_values       jsonb,                      -- DELETE: whole row; UPDATE: changed columns
    new_values       jsonb,                      -- INSERT: whole row; UPDATE: changed columns
    changed_columns  text[]
);

CREATE INDEX IF NOT EXISTS audit_row_changes_time_idx     ON audit.row_changes (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_row_changes_request_idx  ON audit.row_changes (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_row_changes_table_idx    ON audit.row_changes (table_name, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_row_changes_actor_idx    ON audit.row_changes (actor_user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_row_changes_org_idx      ON audit.row_changes (org_id, occurred_at DESC) WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_row_changes_dev_idx      ON audit.row_changes (dev_eui, occurred_at DESC) WHERE dev_eui IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_row_changes_template_idx ON audit.row_changes (table_name, template_id) WHERE template_id IS NOT NULL;

-- Copier watermark for audit.copy_auth_events().
CREATE TABLE IF NOT EXISTS audit.auth_copy_state (
    singleton       boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    last_created_at timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO audit.auth_copy_state DEFAULT VALUES ON CONFLICT DO NOTHING;

ALTER TABLE audit.events          ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.row_changes     ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.auth_copy_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA audit FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Append-only guard: no UPDATE, no TRUNCATE, DELETE only past the retention.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.guard_append_only() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND OLD.occurred_at < now() - audit.retention() THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'audit.% is append-only (% refused)', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE FUNCTION audit.guard_no_truncate() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit.% is append-only (TRUNCATE refused)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE TRIGGER audit_guard_append_only BEFORE UPDATE OR DELETE ON audit.events
    FOR EACH ROW EXECUTE FUNCTION audit.guard_append_only();
CREATE OR REPLACE TRIGGER audit_guard_no_truncate BEFORE TRUNCATE ON audit.events
    FOR EACH STATEMENT EXECUTE FUNCTION audit.guard_no_truncate();

CREATE OR REPLACE TRIGGER audit_guard_append_only BEFORE UPDATE OR DELETE ON audit.row_changes
    FOR EACH ROW EXECUTE FUNCTION audit.guard_append_only();
CREATE OR REPLACE TRIGGER audit_guard_no_truncate BEFORE TRUNCATE ON audit.row_changes
    FOR EACH STATEMENT EXECUTE FUNCTION audit.guard_no_truncate();

-- -----------------------------------------------------------------------------
-- Row trigger.
--   TG_ARGV[0]: comma-separated columns to ignore (an update touching only these
--               is not recorded; they are left out of UPDATE diffs).
--   TG_ARGV[1]: comma-separated secret columns (stored as 'sha256:<16 hex>').
-- 'updated_at' is always ignored.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.log_row_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, extensions, public AS $$
DECLARE
    v_ignore   text[] := array_append(
                   CASE WHEN TG_NARGS > 0 AND TG_ARGV[0] <> '' THEN string_to_array(TG_ARGV[0], ',') ELSE '{}'::text[] END,
                   'updated_at');
    v_secret   text[] := CASE WHEN TG_NARGS > 1 AND TG_ARGV[1] <> '' THEN string_to_array(TG_ARGV[1], ',') ELSE '{}'::text[] END;
    v_old      jsonb;
    v_new      jsonb;
    v_row      jsonb;
    v_old_vals jsonb;
    v_new_vals jsonb;
    v_changed  text[];
    v_col      text;
    v_pk       text[];
    v_headers  jsonb;
    v_ops      text;
    v_source   text;
BEGIN
    BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN v_old := to_jsonb(OLD); END IF;
        IF TG_OP IN ('UPDATE', 'INSERT') THEN v_new := to_jsonb(NEW); END IF;

        -- Fingerprint secrets before anything else reads the rows.
        FOREACH v_col IN ARRAY v_secret LOOP
            IF v_old ? v_col AND jsonb_typeof(v_old -> v_col) <> 'null' THEN
                v_old := jsonb_set(v_old, ARRAY[v_col], to_jsonb('sha256:' ||
                         left(encode(digest(v_old ->> v_col, 'sha256'), 'hex'), 16)));
            END IF;
            IF v_new ? v_col AND jsonb_typeof(v_new -> v_col) <> 'null' THEN
                v_new := jsonb_set(v_new, ARRAY[v_col], to_jsonb('sha256:' ||
                         left(encode(digest(v_new ->> v_col, 'sha256'), 'hex'), 16)));
            END IF;
        END LOOP;

        IF TG_OP = 'UPDATE' THEN
            SELECT array_agg(n.key ORDER BY n.key),
                   jsonb_object_agg(n.key, v_old -> n.key),
                   jsonb_object_agg(n.key, n.value)
              INTO v_changed, v_old_vals, v_new_vals
              FROM jsonb_each(v_new) AS n
             WHERE (v_old -> n.key) IS DISTINCT FROM n.value
               AND NOT (n.key = ANY (v_ignore));
            IF v_changed IS NULL THEN
                RETURN NULL;                   -- nothing that matters changed
            END IF;
            v_row := v_new;
        ELSIF TG_OP = 'INSERT' THEN
            v_new_vals := v_new;
            v_row := v_new;
        ELSE
            v_old_vals := v_old;
            v_row := v_old;
        END IF;

        SELECT array_agg(a.attname::text ORDER BY k.ord)
          INTO v_pk
          FROM pg_index i
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         WHERE i.indrelid = TG_RELID AND i.indisprimary;

        BEGIN
            v_headers := NULLIF(current_setting('request.headers', true), '')::jsonb;
        EXCEPTION WHEN others THEN
            v_headers := NULL;
        END;
        v_ops := NULLIF(current_setting('cw.actor', true), '');

        v_source := COALESCE(NULLIF(v_headers ->> 'x-cw-source', ''),
                             CASE WHEN v_ops IS NOT NULL THEN 'sql-ops' END,
                             CASE WHEN v_headers IS NOT NULL THEN 'postgrest' END,
                             'sql');

        INSERT INTO audit.row_changes (
            request_id, source, actor_user_id, actor_email, actor_label, reason,
            db_role, application_name, table_name, op, row_key,
            org_id, dev_eui, location_id, template_id,
            old_values, new_values, changed_columns)
        VALUES (
            audit.try_uuid(v_headers ->> 'x-cw-request-id'),
            v_source,
            audit.try_uuid(v_headers ->> 'x-cw-actor-id'),
            NULLIF(v_headers ->> 'x-cw-actor-email', ''),
            v_ops,
            COALESCE(NULLIF(current_setting('cw.reason', true), ''), NULLIF(v_headers ->> 'x-cw-reason', '')),
            COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
            NULLIF(current_setting('application_name', true), ''),
            TG_TABLE_NAME,
            TG_OP,
            (SELECT jsonb_object_agg(c, v_row -> c) FROM unnest(v_pk) AS c),
            audit.try_uuid(v_row ->> 'org_id'),
            NULLIF(v_row ->> 'dev_eui', ''),
            audit.try_bigint(v_row ->> 'location_id'),
            audit.try_bigint(CASE WHEN TG_TABLE_NAME IN ('cw_report_templates', 'cw_rule_templates')
                                  THEN v_row ->> 'id' ELSE v_row ->> 'template_id' END),
            v_old_vals,
            v_new_vals,
            v_changed);
    EXCEPTION WHEN others THEN
        RAISE WARNING 'audit.log_row_change failed on %.% (%): % [%]',
            TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, SQLERRM, SQLSTATE;
    END;
    RETURN NULL;
END $$;

-- audit.track(table, ignore, secret, update_of): (re)creates a table's trigger.
-- update_of limits UPDATE firing to those columns (Postgres skips the trigger
-- entirely when an UPDATE sets none of them).
CREATE OR REPLACE FUNCTION audit.track(
    p_table     regclass,
    p_ignore    text   DEFAULT '',
    p_secret    text   DEFAULT '',
    p_update_of text[] DEFAULT NULL
) RETURNS void
    LANGUAGE plpgsql AS $$
DECLARE
    v_update text := 'UPDATE';
BEGIN
    IF p_update_of IS NOT NULL THEN
        v_update := 'UPDATE OF ' || (SELECT string_agg(quote_ident(c), ', ') FROM unnest(p_update_of) AS c);
    END IF;
    -- OR REPLACE, not DROP + CREATE: DROP TRIGGER takes ACCESS EXCLUSIVE and
    -- would stall every read of the table until COMMIT.
    EXECUTE format(
        'CREATE OR REPLACE TRIGGER audit_row_change AFTER INSERT OR DELETE OR %s ON %s '
        'FOR EACH ROW EXECUTE FUNCTION audit.log_row_change(%L, %L)',
        v_update, p_table, p_ignore, p_secret);
END $$;

-- Organizations, people
SELECT audit.track('public.organizations');
SELECT audit.track('public.organization_members');
SELECT audit.track('public.organization_invites', '', 'token_hash');
SELECT audit.track('public.organization_link_requests');
SELECT audit.track('public.profiles', 'last_login');
SELECT audit.track('public.profile_preferences');
SELECT audit.track('public.profile_legal_acceptances');
SELECT audit.track('public.api_keys', '', 'api_key');
-- Devices, locations, gateways, groups, permissions
SELECT audit.track('public.cw_devices', '', '', ARRAY[
    'dev_eui', 'name', 'type', 'upload_interval', 'lat', 'long', 'installed_at',
    'battery_changed_at', 'user_id', 'warranty_start_date', 'location_id',
    'report_endpoint', 'tti_name', 'sensor_serial', 'org_id', 'tti_application_id',
    'crop_type_id', 'group_id']);
SELECT audit.track('public.cw_device_owners');
SELECT audit.track('public.cw_locations');
SELECT audit.track('public.cw_location_owners');
SELECT audit.track('public.cw_device_groups');
SELECT audit.track('public.cw_location_groups');
SELECT audit.track('public.cw_gateways', '', '', ARRAY['gateway_id', 'gateway_name', 'is_public', 'org_id']);
SELECT audit.track('public.cw_gateways_owners');
SELECT audit.track('public.cw_device_inventory', '', 'app_key_enc');
SELECT audit.track('public.cw_device_target_overrides');
-- Reports
SELECT audit.track('public.cw_report_templates');
SELECT audit.track('public.cw_report_template_alert_points');
SELECT audit.track('public.cw_report_template_recipients');
SELECT audit.track('public.cw_report_template_schedule');
SELECT audit.track('public.cw_report_template_data_processing_schedules');
SELECT audit.track('public.cw_device_report_assignments');
SELECT audit.track('public.cw_report_regeneration_queue');
-- Rules
SELECT audit.track('public.cw_rule_templates');
SELECT audit.track('public.cw_rule_template_criteria');
SELECT audit.track('public.cw_rule_template_actions');
SELECT audit.track('public.cw_rule_template_schedules', 'next_fire_at');
SELECT audit.track('public.cw_device_rule_assignments');
-- Notes, relay commands, notifications
SELECT audit.track('public.cw_air_annotations');
SELECT audit.track('public.cw_relay_commands');
SELECT audit.track('public.cw_push_tokens', 'last_seen_at', 'token');
-- Billing
SELECT audit.track('public.device_licenses');
SELECT audit.track('public.billing_customers');
-- Staff reference data
SELECT audit.track('public.cw_device_type');
SELECT audit.track('public.cw_data_metadata');
SELECT audit.track('public.cw_device_x_cw_data_metadata');
SELECT audit.track('public.cw_network_profiles');
SELECT audit.track('public.cw_crop_types');
SELECT audit.track('public.cw_crop_targets');
SELECT audit.track('public.legal_document_versions');

-- -----------------------------------------------------------------------------
-- Copy Supabase Auth's own record (auth.audit_log_entries) into audit.events.
-- token_revoked is skipped (it accompanies every refresh), and so is anything
-- older than the retention (prune would delete it the same night). Idempotent: the
-- watermark re-reads a 10-minute overlap and the unique (source, source_ref)
-- index drops rows already copied. Runs every 5 minutes from pg_cron, never as
-- a trigger on the auth schema, so it can never break sign-in.
-- -----------------------------------------------------------------------------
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
               CASE WHEN lower(b.p ->> 'actor_username') LIKE '%@cropwatch.io' THEN 'staff'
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

-- -----------------------------------------------------------------------------
-- Retention: delete rows older than audit.retention(), and this file's cron
-- job run records older than 7 days.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.prune() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    v_cutoff  timestamptz := now() - audit.retention();
    v_events  bigint;
    v_changes bigint;
BEGIN
    DELETE FROM audit.events WHERE occurred_at < v_cutoff;
    GET DIAGNOSTICS v_events = ROW_COUNT;
    DELETE FROM audit.row_changes WHERE occurred_at < v_cutoff;
    GET DIAGNOSTICS v_changes = ROW_COUNT;
    DELETE FROM cron.job_run_details
     WHERE jobid IN (SELECT jobid FROM cron.job WHERE jobname IN ('audit-copy-auth-events', 'audit-prune-daily'))
       AND end_time < now() - interval '7 days';
    RETURN jsonb_build_object('events', v_events, 'row_changes', v_changes, 'cutoff', v_cutoff);
END $$;

-- -----------------------------------------------------------------------------
-- RPCs for the API (service_role only).
-- -----------------------------------------------------------------------------

-- Records one action. Unknown keys are ignored; bad uuids / IPs become NULL.
CREATE OR REPLACE FUNCTION public.audit_record_event(p_event jsonb) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    v_id bigint;
BEGIN
    INSERT INTO audit.events (
        occurred_at, source, source_ref, request_id, session_id, actor_type, actor_user_id,
        actor_email, org_id, action, outcome, http_method, route, status_code,
        target_type, target_id, dev_eui, location_id, client, ip, user_agent,
        details, duration_ms)
    VALUES (
        COALESCE((p_event ->> 'occurred_at')::timestamptz, now()),
        COALESCE(NULLIF(p_event ->> 'source', ''), 'api'),
        NULLIF(p_event ->> 'source_ref', ''),
        audit.try_uuid(p_event ->> 'request_id'),
        audit.try_uuid(p_event ->> 'session_id'),
        COALESCE(NULLIF(p_event ->> 'actor_type', ''), 'anonymous'),
        audit.try_uuid(p_event ->> 'actor_user_id'),
        NULLIF(p_event ->> 'actor_email', ''),
        audit.try_uuid(p_event ->> 'org_id'),
        p_event ->> 'action',
        COALESCE(NULLIF(p_event ->> 'outcome', ''), 'success'),
        NULLIF(p_event ->> 'http_method', ''),
        NULLIF(p_event ->> 'route', ''),
        (p_event ->> 'status_code')::integer,
        NULLIF(p_event ->> 'target_type', ''),
        NULLIF(p_event ->> 'target_id', ''),
        NULLIF(upper(p_event ->> 'dev_eui'), ''),
        audit.try_bigint(p_event ->> 'location_id'),
        NULLIF(p_event ->> 'client', ''),
        audit.try_inet(p_event ->> 'ip'),
        NULLIF(p_event ->> 'user_agent', ''),
        p_event -> 'details',
        (p_event ->> 'duration_ms')::integer)
    RETURNING id INTO v_id;
    RETURN v_id;
END $$;

-- Newest first, keyset paging on (occurred_at, id): pass the last row's values
-- as p_before_at / p_before_id to get the next page. Returns a jsonb array.
CREATE OR REPLACE FUNCTION public.audit_search_events(
    p_filters   jsonb       DEFAULT '{}'::jsonb,
    p_before_at timestamptz DEFAULT NULL,
    p_before_id bigint      DEFAULT NULL,
    p_limit     integer     DEFAULT 100
) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.occurred_at DESC, e.id DESC), '[]'::jsonb)
      FROM (
        SELECT *
          FROM audit.events e
         WHERE (p_before_at IS NULL OR (e.occurred_at, e.id) < (p_before_at, COALESCE(p_before_id, 9223372036854775807)))
           AND (p_filters ->> 'from'          IS NULL OR e.occurred_at >= (p_filters ->> 'from')::timestamptz)
           AND (p_filters ->> 'to'            IS NULL OR e.occurred_at <  (p_filters ->> 'to')::timestamptz)
           AND (p_filters ->> 'actor_user_id' IS NULL OR e.actor_user_id = (p_filters ->> 'actor_user_id')::uuid)
           AND (p_filters ->> 'actor_email'   IS NULL OR strpos(lower(e.actor_email), lower(p_filters ->> 'actor_email')) > 0)
           AND (p_filters ->> 'actor_type'    IS NULL OR e.actor_type = p_filters ->> 'actor_type')
           AND (p_filters ->> 'org_id'        IS NULL OR e.org_id = (p_filters ->> 'org_id')::uuid)
           AND (p_filters ->> 'dev_eui'       IS NULL OR e.dev_eui = upper(p_filters ->> 'dev_eui'))
           AND (p_filters ->> 'location_id'   IS NULL OR e.location_id = (p_filters ->> 'location_id')::bigint)
           AND (p_filters ->> 'action'        IS NULL OR left(e.action, length(p_filters ->> 'action')) = p_filters ->> 'action')
           AND (p_filters ->> 'outcome'       IS NULL OR e.outcome = p_filters ->> 'outcome')
           AND (p_filters ->> 'source'        IS NULL OR e.source = p_filters ->> 'source')
           AND (p_filters ->> 'client'        IS NULL OR e.client = p_filters ->> 'client')
           AND (p_filters ->> 'request_id'    IS NULL OR e.request_id = (p_filters ->> 'request_id')::uuid)
           AND (p_filters ->> 'target_type'   IS NULL OR e.target_type = p_filters ->> 'target_type')
           AND (p_filters ->> 'target_id'     IS NULL OR e.target_id = p_filters ->> 'target_id')
           AND (p_filters -> 'exclude_actions' IS NULL OR NOT (e.action = ANY (
                    ARRAY(SELECT jsonb_array_elements_text(p_filters -> 'exclude_actions')))))
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
      ) e
$$;

CREATE OR REPLACE FUNCTION public.audit_search_row_changes(
    p_filters   jsonb       DEFAULT '{}'::jsonb,
    p_before_at timestamptz DEFAULT NULL,
    p_before_id bigint      DEFAULT NULL,
    p_limit     integer     DEFAULT 100
) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.occurred_at DESC, c.id DESC), '[]'::jsonb)
      FROM (
        SELECT *
          FROM audit.row_changes c
         WHERE (p_before_at IS NULL OR (c.occurred_at, c.id) < (p_before_at, COALESCE(p_before_id, 9223372036854775807)))
           AND (p_filters ->> 'from'            IS NULL OR c.occurred_at >= (p_filters ->> 'from')::timestamptz)
           AND (p_filters ->> 'to'              IS NULL OR c.occurred_at <  (p_filters ->> 'to')::timestamptz)
           AND (p_filters ->> 'request_id'      IS NULL OR c.request_id = (p_filters ->> 'request_id')::uuid)
           AND (p_filters ->> 'table_name'      IS NULL OR c.table_name = p_filters ->> 'table_name')
           AND (p_filters ->> 'op'              IS NULL OR c.op = upper(p_filters ->> 'op'))
           AND (p_filters ->> 'source'          IS NULL OR c.source = p_filters ->> 'source')
           AND (p_filters ->> 'actor_user_id'   IS NULL OR c.actor_user_id = (p_filters ->> 'actor_user_id')::uuid)
           AND (p_filters ->> 'org_id'          IS NULL OR c.org_id = (p_filters ->> 'org_id')::uuid)
           AND (p_filters ->> 'dev_eui'         IS NULL OR c.dev_eui = upper(p_filters ->> 'dev_eui'))
           AND (p_filters ->> 'location_id'     IS NULL OR c.location_id = (p_filters ->> 'location_id')::bigint)
           AND (p_filters ->> 'template_id'     IS NULL OR c.template_id = (p_filters ->> 'template_id')::bigint)
           AND (p_filters ->> 'tx_id'           IS NULL OR c.tx_id = (p_filters ->> 'tx_id')::bigint)
           AND (p_filters -> 'row_key'          IS NULL OR c.row_key @> (p_filters -> 'row_key'))
           AND (COALESCE((p_filters ->> 'without_request')::boolean, false) = false OR c.request_id IS NULL)
         ORDER BY c.occurred_at DESC, c.id DESC
         LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
      ) c
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA audit FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.audit_record_event(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.audit_search_events(jsonb, timestamptz, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.audit_search_row_changes(jsonb, timestamptz, bigint, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_record_event(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.audit_search_events(jsonb, timestamptz, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.audit_search_row_changes(jsonb, timestamptz, bigint, integer) TO service_role;

COMMIT;

-- -----------------------------------------------------------------------------
-- Backfill Supabase Auth history (last 3 years, ~57k rows, a few seconds), then
-- schedule the jobs. Separate from the transaction above so a slow backfill
-- never holds the trigger DDL. Re-running copies nothing new.
-- -----------------------------------------------------------------------------
SELECT audit.copy_auth_events(1000000) AS auth_events_copied;

-- cron.schedule with an existing name updates that job, so this is re-runnable.
SELECT cron.schedule('audit-copy-auth-events', '*/5 * * * *', $$SELECT audit.copy_auth_events()$$);
SELECT cron.schedule('audit-prune-daily', '37 3 * * *', $$SELECT audit.prune()$$);

-- -----------------------------------------------------------------------------
-- VERIFY (read-only)
-- -----------------------------------------------------------------------------
-- Triggers in place (expect one row per audited table):
--   SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
--    WHERE t.tgname = 'audit_row_change' ORDER BY 1;
-- Latest row changes / events:
--   SELECT occurred_at, source, actor_email, table_name, op, row_key, changed_columns
--     FROM audit.row_changes ORDER BY id DESC LIMIT 20;
--   SELECT occurred_at, source, actor_email, action, outcome, ip
--     FROM audit.events ORDER BY occurred_at DESC LIMIT 20;
-- Jobs:
--   SELECT jobname, schedule, active FROM cron.job WHERE jobname LIKE 'audit-%';
--
-- OPS: tag a manual SQL session so its changes carry a name and a reason:
--   BEGIN; SET LOCAL cw.actor = 'kevin'; SET LOCAL cw.reason = '2026-12-01_fix_x.sql'; ... COMMIT;
--
-- ROLLBACK (stops recording; keeps what was recorded):
--   SELECT cron.unschedule('audit-copy-auth-events'); SELECT cron.unschedule('audit-prune-daily');
--   DO $$ DECLARE r record; BEGIN
--     FOR r IN SELECT t.tgrelid::regclass AS tbl FROM pg_trigger t WHERE t.tgname = 'audit_row_change' LOOP
--       EXECUTE format('DROP TRIGGER audit_row_change ON %s', r.tbl);
--     END LOOP; END $$;
