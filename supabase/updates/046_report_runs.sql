-- =============================================================================
-- 046_report_runs.sql
-- =============================================================================
-- Report run ledger for CW-Reports (cw-report-generator): which scheduled
-- report runs happened, which reports each produced or skipped and why, and
-- which emails went out.
--
-- Why: the weekly run (VPS cron, Mondays 01:00 JST) keeps no record of what it
-- sent. Its dispatch.json is deleted by --cleanup and the only trace is stdout
-- in cron.log, so any second run (a manual re-run, or the cwdb standby of
-- STANDBY_FAILOVER_PLAN.md phase 3) re-sends every email, and a crash mid-send
-- leaves an unknown partial set. Reports without data drop out of the email
-- without a word.
--
-- Three tables, written only by CW-Reports (service role) through the
-- functions below:
--
--  A) cw_report_runs: one row per (schedule, scope, period). A run takes it as
--     a lease before generating anything. cw_report_run_take_lease() is one
--     INSERT ... ON CONFLICT DO UPDATE ... WHERE, so of two hosts starting the
--     same period at the same time exactly one gets it. A live lease or a
--     'sent' run makes the other exit. 'failed', 'partial' and 'generated'
--     runs, and 'running' runs whose lease expired (the host died), can be
--     taken again. The holder refreshes the lease every 60 s
--     (cw_report_run_heartbeat) and closes it with cw_report_run_finish().
--     scope is 'all' for the scheduled run and 'templates:<ids>' for a run
--     limited with --template-id (drills, tests), so a test run never stands
--     in for the real one.
--     period_start / period_end are the full days the reports cover
--     (00:00:00 to 23:59:59 in the run's time zone), so the cron's default
--     window and an explicit --start/--end for the same week are one period.
--
--  B) cw_report_run_items: one row per expected report in the latest attempt
--     of a run: generated, skipped (no_data, insufficient_data, no_recipients)
--     or failed (error). A run is 'partial' when an item failed or an email
--     did not go out; skipped items leave it 'sent'.
--
--  C) cw_report_email_sends: one row per email bundle per period, claimed
--     before the SMTP send (cw_report_email_claim) and marked after it
--     (cw_report_email_mark). bundle_key is a sha256 of the sorted recipient
--     addresses plus the sorted report ids, computed by CW-Reports.
--       'sent'                     -> skip the bundle
--       'failed'                   -> claim it again and retry
--       'claimed' for over 15 min  -> the claiming host died mid-send and it is
--                                     unknown whether the email went out:
--                                     never re-sent (fail closed), reported
--     Only the current lease holder can claim (a host that lost its lease
--     gets 'lease_lost' and sends nothing).
--
-- To re-send a period on purpose, delete its cw_report_email_sends rows and
-- set the run to 'failed' (see the OPS block in the footer).
--
-- No foreign keys to cw_report_templates / cw_devices: the history must
-- survive a device or template deletion (and delete_device() from 028 must
-- not trip over it).
--
-- RLS enabled with no policies, anon/authenticated revoked, functions
-- executable by service_role only (same posture as 016 and 042).
--
-- Re-runnable: CREATE ... IF NOT EXISTS / CREATE OR REPLACE.
-- Run BEFORE deploying the CW-Reports release that uses it (that release
-- refuses to send without these tables). The old CW-Reports ignores them.
-- After running: add the tables and functions to database.types.ts if the API
-- ever reads them (it does not today).
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- A) Runs
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cw_report_runs (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule          text        NOT NULL CHECK (schedule IN ('daily', 'weekly', 'monthly')),
  scope             text        NOT NULL DEFAULT 'all'
                                CHECK (scope = 'all' OR scope ~ '^templates:[0-9]+(,[0-9]+)*$'),
  period_start      timestamptz NOT NULL,
  period_end        timestamptz NOT NULL,
  timezone          text        NOT NULL DEFAULT 'Asia/Tokyo',
  status            text        NOT NULL
                                CHECK (status IN ('running', 'generated', 'sent', 'partial', 'failed')),
  host              text        NOT NULL,              -- hostname of the lease holder (display)
  lease_token       uuid        NOT NULL,              -- proves which process holds the lease
  lease_expires_at  timestamptz NOT NULL,
  attempts          integer     NOT NULL DEFAULT 1,
  started_at        timestamptz NOT NULL DEFAULT now(),
  heartbeat_at      timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  reports_expected  integer,
  reports_generated integer,
  bundles_total     integer,
  bundles_sent      integer,
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end > period_start),
  CONSTRAINT cw_report_runs_period_key UNIQUE (schedule, scope, period_start, period_end)
);

-- The status server and the cwdb controller read the latest run per schedule.
CREATE INDEX IF NOT EXISTS idx_cw_report_runs_latest
  ON public.cw_report_runs (schedule, scope, period_start DESC);

ALTER TABLE public.cw_report_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cw_report_runs FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- B) Items (latest attempt of a run)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cw_report_run_items (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id      bigint      NOT NULL REFERENCES public.cw_report_runs (id) ON DELETE CASCADE,
  template_id bigint      NOT NULL,
  dev_eui     text        NOT NULL,
  status      text        NOT NULL CHECK (status IN ('generated', 'skipped', 'failed')),
  reason      text        CHECK (reason IN ('no_data', 'insufficient_data', 'no_recipients', 'error')),
  detail      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'generated') = (reason IS NULL)),
  CONSTRAINT cw_report_run_items_report_key UNIQUE (run_id, template_id, dev_eui)
);

ALTER TABLE public.cw_report_run_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cw_report_run_items FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- C) Email sends
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cw_report_email_sends (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- RESTRICT: deleting a run must not silently forget what was sent for it.
  run_id           bigint      NOT NULL REFERENCES public.cw_report_runs (id) ON DELETE RESTRICT,
  schedule         text        NOT NULL,
  period_start     timestamptz NOT NULL,
  period_end       timestamptz NOT NULL,
  bundle_key       text        NOT NULL CHECK (bundle_key ~ '^[0-9a-f]{64}$'),
  status           text        NOT NULL CHECK (status IN ('claimed', 'sent', 'failed')),
  claimed_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  host             text        NOT NULL,
  recipients_count integer     NOT NULL CHECK (recipients_count > 0),
  attempts         integer     NOT NULL DEFAULT 1,
  error            text,
  CONSTRAINT cw_report_email_sends_bundle_key UNIQUE (schedule, period_start, period_end, bundle_key)
);

CREATE INDEX IF NOT EXISTS idx_cw_report_email_sends_run
  ON public.cw_report_email_sends (run_id);

ALTER TABLE public.cw_report_email_sends ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cw_report_email_sends FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- Functions (service_role only). All times come from the database clock, so
-- two hosts with different clocks agree on when a lease or claim expired.
-- -----------------------------------------------------------------------------

-- Take (or retake) the lease for one period. Returns
--   {taken, run_id, lease_token (only when taken), status, host,
--    lease_expires_at, attempts}
-- taken=false: another process holds a live lease, or the run is already 'sent'.
CREATE OR REPLACE FUNCTION public.cw_report_run_take_lease(
  p_schedule      text,
  p_scope         text,
  p_period_start  timestamptz,
  p_period_end    timestamptz,
  p_timezone      text,
  p_host          text,
  p_lease_seconds integer
) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_run public.cw_report_runs;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'p_lease_seconds must be between 60 and 3600, got %', p_lease_seconds;
  END IF;

  INSERT INTO public.cw_report_runs AS r
    (schedule, scope, period_start, period_end, timezone, status, host,
     lease_token, lease_expires_at, started_at, heartbeat_at)
  VALUES
    (p_schedule, p_scope, p_period_start, p_period_end, p_timezone, 'running', p_host,
     gen_random_uuid(), now() + make_interval(secs => p_lease_seconds), now(), now())
  ON CONFLICT ON CONSTRAINT cw_report_runs_period_key DO UPDATE
    SET status            = 'running',
        host              = EXCLUDED.host,
        timezone          = EXCLUDED.timezone,
        lease_token       = EXCLUDED.lease_token,
        lease_expires_at  = EXCLUDED.lease_expires_at,
        attempts          = r.attempts + 1,
        started_at        = now(),
        heartbeat_at      = now(),
        finished_at       = NULL,
        reports_expected  = NULL,
        reports_generated = NULL,
        bundles_total     = NULL,
        bundles_sent      = NULL,
        error             = NULL
    WHERE r.status IN ('failed', 'partial', 'generated')
       OR (r.status = 'running' AND r.lease_expires_at < now())
  RETURNING r.* INTO v_run;

  IF FOUND THEN
    -- Items describe the latest attempt only.
    DELETE FROM public.cw_report_run_items i WHERE i.run_id = v_run.id;
    RETURN jsonb_build_object(
      'taken', true, 'run_id', v_run.id, 'lease_token', v_run.lease_token,
      'status', v_run.status, 'host', v_run.host,
      'lease_expires_at', v_run.lease_expires_at, 'attempts', v_run.attempts);
  END IF;

  SELECT * INTO v_run FROM public.cw_report_runs r
   WHERE r.schedule = p_schedule AND r.scope = p_scope
     AND r.period_start = p_period_start AND r.period_end = p_period_end;
  RETURN jsonb_build_object(
    'taken', false, 'run_id', v_run.id,
    'status', v_run.status, 'host', v_run.host,
    'lease_expires_at', v_run.lease_expires_at, 'attempts', v_run.attempts);
END;
$$;

-- Extend a held lease. false = the lease is no longer ours (expired and taken
-- by another process, or the run was closed).
CREATE OR REPLACE FUNCTION public.cw_report_run_heartbeat(
  p_run_id        bigint,
  p_lease_token   uuid,
  p_lease_seconds integer
) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'p_lease_seconds must be between 60 and 3600, got %', p_lease_seconds;
  END IF;
  UPDATE public.cw_report_runs r
     SET heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => p_lease_seconds)
   WHERE r.id = p_run_id AND r.lease_token = p_lease_token AND r.status = 'running';
  RETURN FOUND;
END;
$$;

-- Close a held lease with the final status and counts. false = not ours any more.
CREATE OR REPLACE FUNCTION public.cw_report_run_finish(
  p_run_id            bigint,
  p_lease_token       uuid,
  p_status            text,
  p_reports_expected  integer,
  p_reports_generated integer,
  p_bundles_total     integer,
  p_bundles_sent      integer,
  p_error             text
) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_status NOT IN ('generated', 'sent', 'partial', 'failed') THEN
    RAISE EXCEPTION 'p_status must be generated, sent, partial or failed, got %', p_status;
  END IF;
  UPDATE public.cw_report_runs r
     SET status            = p_status,
         finished_at       = now(),
         heartbeat_at      = now(),
         lease_expires_at  = now(),
         reports_expected  = p_reports_expected,
         reports_generated = p_reports_generated,
         bundles_total     = p_bundles_total,
         bundles_sent      = p_bundles_sent,
         error             = left(p_error, 4000)
   WHERE r.id = p_run_id AND r.lease_token = p_lease_token AND r.status = 'running';
  RETURN FOUND;
END;
$$;

-- Claim one email bundle before sending it. Returns {outcome, send_id, status,
-- claimed_at, host}; outcome is one of
--   claimed     send it, then call cw_report_email_mark(send_id, ...)
--   sent        already sent for this period: skip
--   stale       claimed over p_stale_after_seconds ago and never marked: the
--               claimer died mid-send, unknown whether it went out; never re-sent
--   busy        claimed recently by someone else: skip, do not send
--   lease_lost  this process no longer holds the run's lease: send nothing
CREATE OR REPLACE FUNCTION public.cw_report_email_claim(
  p_run_id              bigint,
  p_lease_token         uuid,
  p_bundle_key          text,
  p_host                text,
  p_recipients_count    integer,
  p_stale_after_seconds integer DEFAULT 900
) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_run  public.cw_report_runs;
  v_send public.cw_report_email_sends;
BEGIN
  SELECT * INTO v_run FROM public.cw_report_runs r
   WHERE r.id = p_run_id AND r.lease_token = p_lease_token AND r.status = 'running'
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'lease_lost');
  END IF;

  INSERT INTO public.cw_report_email_sends AS s
    (run_id, schedule, period_start, period_end, bundle_key, status, claimed_at, host, recipients_count)
  VALUES
    (v_run.id, v_run.schedule, v_run.period_start, v_run.period_end, p_bundle_key, 'claimed', now(),
     p_host, p_recipients_count)
  ON CONFLICT ON CONSTRAINT cw_report_email_sends_bundle_key DO UPDATE
    SET status = 'claimed',
        run_id = EXCLUDED.run_id,
        claimed_at = now(),
        sent_at = NULL,
        host = EXCLUDED.host,
        recipients_count = EXCLUDED.recipients_count,
        attempts = s.attempts + 1,
        error = NULL
    WHERE s.status = 'failed'
  RETURNING s.* INTO v_send;

  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'claimed', 'send_id', v_send.id, 'status', v_send.status,
                              'claimed_at', v_send.claimed_at, 'host', v_send.host);
  END IF;

  SELECT * INTO v_send FROM public.cw_report_email_sends s
   WHERE s.schedule = v_run.schedule AND s.period_start = v_run.period_start
     AND s.period_end = v_run.period_end AND s.bundle_key = p_bundle_key;
  RETURN jsonb_build_object(
    'outcome', CASE
                 WHEN v_send.status = 'sent' THEN 'sent'
                 WHEN v_send.claimed_at < now() - make_interval(secs => p_stale_after_seconds) THEN 'stale'
                 ELSE 'busy'
               END,
    'send_id', v_send.id, 'status', v_send.status,
    'claimed_at', v_send.claimed_at, 'host', v_send.host);
END;
$$;

-- Record the outcome of a claimed send. Only a 'claimed' row changes; false
-- otherwise (already marked).
CREATE OR REPLACE FUNCTION public.cw_report_email_mark(
  p_send_id bigint,
  p_status  text,
  p_error   text DEFAULT NULL
) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'p_status must be sent or failed, got %', p_status;
  END IF;
  UPDATE public.cw_report_email_sends s
     SET status = p_status,
         sent_at = CASE WHEN p_status = 'sent' THEN now() END,
         error = left(p_error, 4000)
   WHERE s.id = p_send_id AND s.status = 'claimed';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.cw_report_run_take_lease(text, text, timestamptz, timestamptz, text, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cw_report_run_heartbeat(bigint, uuid, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cw_report_run_finish(bigint, uuid, text, integer, integer, integer, integer, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cw_report_email_claim(bigint, uuid, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cw_report_email_mark(bigint, text, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.cw_report_run_take_lease(text, text, timestamptz, timestamptz, text, text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.cw_report_run_heartbeat(bigint, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.cw_report_run_finish(bigint, uuid, text, integer, integer, integer, integer, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.cw_report_email_claim(bigint, uuid, text, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.cw_report_email_mark(bigint, text, text) TO service_role;

COMMENT ON TABLE public.cw_report_runs IS
  'CW-Reports run ledger: one row per (schedule, scope, period), taken as a lease by the generating host. See 046_report_runs.sql.';
COMMENT ON TABLE public.cw_report_run_items IS
  'One row per expected report in the latest attempt of a cw_report_runs row: generated, skipped (with reason) or failed.';
COMMENT ON TABLE public.cw_report_email_sends IS
  'One row per report email bundle per period, claimed before sending; a stale claim is never re-sent (fail closed).';

COMMIT;

-- =============================================================================
-- OPS (not run by this file)
-- =============================================================================
-- Last runs:
--   SELECT id, schedule, scope, period_start, status, host, attempts, started_at, finished_at,
--          reports_expected, reports_generated, bundles_total, bundles_sent, error
--     FROM public.cw_report_runs ORDER BY period_start DESC, id DESC LIMIT 10;
--
-- Skipped and failed reports of a run:
--   SELECT template_id, dev_eui, status, reason, detail
--     FROM public.cw_report_run_items WHERE run_id = <id> AND status <> 'generated';
--
-- Emails claimed but never marked (stale: decide by hand whether to re-send):
--   SELECT * FROM public.cw_report_email_sends
--    WHERE status = 'claimed' AND claimed_at < now() - interval '15 minutes';
--
-- Re-send a whole period on purpose (the next run sends every bundle again):
--   BEGIN;
--   DELETE FROM public.cw_report_email_sends
--    WHERE schedule = 'weekly' AND period_start = '<period_start>';
--   UPDATE public.cw_report_runs SET status = 'failed', error = 'reset by <who> for a re-send'
--    WHERE schedule = 'weekly' AND scope = 'all' AND period_start = '<period_start>';
--   COMMIT;
--
-- Remove everything (rollback of this file; CW-Reports from this release then
-- refuses to send, so roll that back first):
--   DROP FUNCTION IF EXISTS public.cw_report_email_mark(bigint, text, text);
--   DROP FUNCTION IF EXISTS public.cw_report_email_claim(bigint, uuid, text, text, integer, integer);
--   DROP FUNCTION IF EXISTS public.cw_report_run_finish(bigint, uuid, text, integer, integer, integer, integer, text);
--   DROP FUNCTION IF EXISTS public.cw_report_run_heartbeat(bigint, uuid, integer);
--   DROP FUNCTION IF EXISTS public.cw_report_run_take_lease(text, text, timestamptz, timestamptz, text, text, integer);
--   DROP TABLE IF EXISTS public.cw_report_email_sends, public.cw_report_run_items, public.cw_report_runs;
