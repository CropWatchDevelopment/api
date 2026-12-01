-- =============================================================================
-- 045_audit_log_smoke_test.sql: run right after 045_audit_log.sql.
-- =============================================================================
-- CHANGES NOTHING. It acts like the API (role service_role plus the x-cw-*
-- headers), makes real writes, checks what the audit log recorded, and then
-- ends with a deliberate error, so Postgres undoes every write, the audit rows
-- included. The SQL editor may warn about a destructive query: that is the
-- test's own UPDATE / DELETE, which the final error rolls back.
--
-- Expected result, shown as an error:
--   AUDIT SMOKE TEST PASSED (N checks) ...
-- Anything else lists the failed checks (or the unexpected error). Nothing is
-- changed either way.
-- =============================================================================

DO $$
DECLARE
    v_req       uuid := gen_random_uuid();
    v_actor     uuid := gen_random_uuid();
    v_email     text := 'smoke-test@cropwatch.io';
    v_tpl       bigint;
    v_tpl_name  text;
    v_points    integer;
    v_dev       text;
    v_token_row record;
    v_event     bigint;
    v_search    jsonb;
    v_n         integer;
    v_copied    integer;
    v_prune     jsonb;
    v_checks    integer := 0;
    v_fail      text[] := '{}';
BEGIN
    SET LOCAL lock_timeout = '5s';

    -- A report template that has alert points (the 2026-11-24 case), any device.
    SELECT template_id INTO v_tpl FROM public.cw_report_template_alert_points ORDER BY template_id LIMIT 1;
    SELECT name INTO v_tpl_name FROM public.cw_report_templates WHERE id = v_tpl;
    SELECT count(*) INTO v_points FROM public.cw_report_template_alert_points WHERE template_id = v_tpl;
    SELECT min(dev_eui) INTO v_dev FROM public.cw_devices;
    SELECT token, user_id INTO v_token_row FROM public.cw_push_tokens LIMIT 1;

    -- ---------------------------------------------------------------- as the API
    PERFORM set_config('request.headers', jsonb_build_object(
        'x-cw-source', 'api',
        'x-cw-request-id', v_req,
        'x-cw-actor-id', v_actor,
        'x-cw-actor-email', v_email)::text, true);
    PERFORM set_config('role', 'service_role', true);

    UPDATE public.cw_report_templates SET name = COALESCE(name, '') || ' [smoke]' WHERE id = v_tpl;
    DELETE FROM public.cw_report_template_alert_points WHERE template_id = v_tpl;
    UPDATE public.cw_devices SET last_data_updated_at = now() WHERE dev_eui = v_dev;  -- telemetry: no record
    UPDATE public.cw_devices SET name = name WHERE dev_eui = v_dev;                   -- no change: no record
    UPDATE public.cw_devices SET name = COALESCE(name, '') || ' [smoke]' WHERE dev_eui = v_dev; -- one record
    IF v_token_row.token IS NOT NULL THEN
        UPDATE public.cw_push_tokens SET last_seen_at = now()                          -- ignored column: no record
         WHERE token = v_token_row.token AND user_id = v_token_row.user_id;
        UPDATE public.cw_push_tokens SET token = token || '-smoke'                      -- secret: fingerprint only
         WHERE token = v_token_row.token AND user_id = v_token_row.user_id;
    END IF;

    v_event := public.audit_record_event(jsonb_build_object(
        'action', 'smoke.test', 'actor_type', 'staff', 'actor_user_id', v_actor,
        'actor_email', v_email, 'request_id', v_req, 'ip', '203.0.113.5', 'client', 'web',
        'details', jsonb_build_object('note', 'smoke test')));
    v_search := public.audit_search_row_changes(jsonb_build_object('request_id', v_req));

    v_checks := v_checks + 1;
    BEGIN
        DELETE FROM audit.events WHERE id = v_event;
        v_fail := v_fail || 'service_role can delete audit.events'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    v_checks := v_checks + 1;
    BEGIN
        UPDATE audit.row_changes SET actor_email = 'x' WHERE request_id = v_req;
        v_fail := v_fail || 'service_role can update audit.row_changes'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- ------------------------------------------- as a signed-in user, and anon
    PERFORM set_config('role', 'authenticated', true);
    v_checks := v_checks + 1;
    BEGIN
        PERFORM public.audit_search_events('{}'::jsonb);
        v_fail := v_fail || 'authenticated can call audit_search_events'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('role', 'anon', true);
    v_checks := v_checks + 1;
    BEGIN
        PERFORM public.audit_record_event('{"action":"x"}'::jsonb);
        v_fail := v_fail || 'anon can call audit_record_event'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    -- ---------------------------------------------------- back to the SQL editor
    PERFORM set_config('role', 'none', true);
    PERFORM set_config('request.headers', '', true);

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.row_changes
     WHERE request_id = v_req AND table_name = 'cw_report_templates' AND op = 'UPDATE'
       AND 'name' = ANY (changed_columns) AND old_values ? 'name'
       AND new_values ->> 'name' = COALESCE(v_tpl_name, '') || ' [smoke]'
       AND source = 'api' AND actor_user_id = v_actor AND actor_email = v_email
       AND db_role = 'service_role' AND template_id = v_tpl;
    IF v_n <> 1 THEN v_fail := v_fail || format('template update: %s rows, expected 1', v_n); END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.row_changes
     WHERE request_id = v_req AND table_name = 'cw_report_template_alert_points' AND op = 'DELETE'
       AND template_id = v_tpl AND old_values ? 'id' AND new_values IS NULL;
    IF v_n <> v_points THEN v_fail := v_fail || format('alert point deletes: %s rows, expected %s', v_n, v_points); END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.row_changes
     WHERE request_id = v_req AND table_name = 'cw_devices';
    IF v_n <> 1 THEN v_fail := v_fail || format('cw_devices: %s rows, expected 1 (only the name change)', v_n); END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.row_changes
     WHERE request_id = v_req AND table_name = 'cw_devices' AND dev_eui = v_dev
       AND changed_columns = ARRAY['name'] AND row_key = jsonb_build_object('dev_eui', v_dev);
    IF v_n <> 1 THEN v_fail := v_fail || 'cw_devices row has the wrong dev_eui / row_key / changed columns'::text; END IF;

    IF v_token_row.token IS NOT NULL THEN
        v_checks := v_checks + 1;
        SELECT count(*) INTO v_n FROM audit.row_changes
         WHERE request_id = v_req AND table_name = 'cw_push_tokens';
        IF v_n <> 1 THEN v_fail := v_fail || format('cw_push_tokens: %s rows, expected 1', v_n); END IF;

        v_checks := v_checks + 1;
        SELECT count(*) INTO v_n FROM audit.row_changes
         WHERE request_id = v_req AND table_name = 'cw_push_tokens'
           AND old_values ->> 'token' ~ '^sha256:[0-9a-f]{16}$'
           AND new_values ->> 'token' ~ '^sha256:[0-9a-f]{16}$'
           AND row_key ->> 'token' ~ '^sha256:[0-9a-f]{16}$';
        IF v_n <> 1 THEN v_fail := v_fail || 'push token stored without its fingerprint'::text; END IF;
    END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.row_changes WHERE request_id = v_req;
    IF jsonb_array_length(v_search) <> v_n THEN
        v_fail := v_fail || format('audit_search_row_changes returned %s, expected %s', jsonb_array_length(v_search), v_n);
    END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.events
     WHERE id = v_event AND action = 'smoke.test' AND actor_email = v_email
       AND ip = '203.0.113.5'::inet AND client = 'web' AND outcome = 'success' AND source = 'api';
    IF v_n <> 1 THEN v_fail := v_fail || 'audit_record_event row is wrong'::text; END IF;

    -- Append-only, even for the SQL editor.
    v_checks := v_checks + 1;
    BEGIN
        UPDATE audit.events SET action = 'tampered' WHERE id = v_event;
        v_fail := v_fail || 'UPDATE of audit.events was allowed'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    v_checks := v_checks + 1;
    BEGIN
        DELETE FROM audit.row_changes WHERE request_id = v_req;
        v_fail := v_fail || 'DELETE of new audit.row_changes was allowed'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM pg_trigger
     WHERE tgname IN ('audit_guard_append_only', 'audit_guard_no_truncate')
       AND tgrelid IN ('audit.events'::regclass, 'audit.row_changes'::regclass);
    IF v_n <> 4 THEN v_fail := v_fail || format('guard triggers: %s, expected 4', v_n); END IF;

    -- Every audited table has its trigger.
    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM pg_trigger WHERE tgname = 'audit_row_change' AND tgenabled <> 'D';
    IF v_n <> 42 THEN v_fail := v_fail || format('audit_row_change triggers: %s, expected 42', v_n); END IF;

    -- Supabase Auth copy: backfilled, and a second run copies nothing new.
    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM audit.events WHERE source = 'supabase-auth';
    IF v_n < 50000 THEN v_fail := v_fail || format('auth backfill: %s events, expected about 57k', v_n); END IF;
    v_checks := v_checks + 1;
    v_copied := audit.copy_auth_events();
    v_copied := audit.copy_auth_events();
    IF v_copied <> 0 THEN v_fail := v_fail || format('copy_auth_events is not idempotent: second run copied %s', v_copied); END IF;

    -- Retention: prune keeps everything younger than 3 years.
    v_checks := v_checks + 1;
    v_prune := audit.prune();
    SELECT count(*) INTO v_n FROM audit.row_changes WHERE request_id = v_req;
    IF v_n = 0 OR (v_prune ->> 'row_changes')::bigint <> 0 THEN
        v_fail := v_fail || format('prune removed young rows: %s', v_prune);
    END IF;

    v_checks := v_checks + 1;
    SELECT count(*) INTO v_n FROM cron.job
     WHERE jobname IN ('audit-copy-auth-events', 'audit-prune-daily') AND active;
    IF v_n <> 2 THEN v_fail := v_fail || format('cron jobs: %s active, expected 2', v_n); END IF;

    IF cardinality(v_fail) > 0 THEN
        RAISE EXCEPTION 'AUDIT SMOKE TEST FAILED (% of % checks): %',
            cardinality(v_fail), v_checks, array_to_string(v_fail, ' | ');
    END IF;
    RAISE EXCEPTION 'AUDIT SMOKE TEST PASSED (% checks). This error is deliberate: it undoes the test writes.', v_checks;
END $$;
