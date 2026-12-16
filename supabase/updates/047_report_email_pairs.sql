-- =============================================================================
-- 047_report_email_pairs.sql
-- =============================================================================
-- Report emails are deduplicated per (recipient, report), not per bundle.
--
-- Why: 046 identifies an email by its bundle_key, a sha256 of the recipients
-- plus the report set. A retry of a 'partial' run builds different bundles
-- whenever the report set changed: a report that failed on the first attempt
-- now generates, or a template gained a recipient or a device. The new bundle
-- has a new key, so its claim succeeds and everyone in it gets the reports
-- they already had a second time.
--
-- 047 records which recipients and which reports each email carried. Every
-- recipient of an email gets every report in it, so an email covers the
-- (recipient, report) pairs of recipients x report_ids.
--  - CW-Reports reads the period's 'sent' and 'claimed' emails before it
--    plans bundles and leaves out every pair they cover, so a retry sends only
--    what is missing.
--  - cw_report_email_claim() refuses (outcome 'overlap') an email that would
--    repeat a pair already sent or claimed for the period, in any scope. It
--    takes a per-period advisory lock first, so two runs of the same period
--    (a --template-id run next to the scheduled one) cannot both claim the
--    same pair.
-- A 'claimed' email that was never marked keeps covering its pairs: it is
-- unknown whether it went out, so those pairs are never re-sent (fail closed);
-- CW-Reports reports them on every run until someone resolves the row (see
-- OPS below). A 'failed' email covers nothing: the relay refused it, so its
-- pairs are sent again by the next attempt.
--
-- Changes:
--  - cw_report_email_sends gets recipients text[] (lowercased, sorted) and
--    report_ids text[] ('<template_id>:<dev_eui>', sorted), both NOT NULL.
--  - cw_report_email_claim is replaced: it takes p_recipients and p_report_ids
--    instead of p_recipients_count (recipients_count is now their count) and
--    can answer 'overlap'.
--
-- Run AFTER 046 and BEFORE deploying the CW-Reports release that passes
-- recipients to the claim. Nothing calls the 046 claim yet (that release was
-- never deployed), and this file refuses to run if any email row exists
-- without the new columns.
-- Re-runnable.
-- =============================================================================

BEGIN;

ALTER TABLE public.cw_report_email_sends ADD COLUMN IF NOT EXISTS recipients text[];
ALTER TABLE public.cw_report_email_sends ADD COLUMN IF NOT EXISTS report_ids text[];

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.cw_report_email_sends WHERE recipients IS NULL OR report_ids IS NULL) THEN
    RAISE EXCEPTION
      '047: cw_report_email_sends has rows without recipients/report_ids (claimed through the 046 '
      'function). Fill them in by hand, or delete them if those emails are recorded elsewhere, then re-run.';
  END IF;
END;
$$;

ALTER TABLE public.cw_report_email_sends
  ALTER COLUMN recipients SET NOT NULL,
  ALTER COLUMN report_ids SET NOT NULL;

ALTER TABLE public.cw_report_email_sends DROP CONSTRAINT IF EXISTS cw_report_email_sends_pairs_check;
ALTER TABLE public.cw_report_email_sends ADD CONSTRAINT cw_report_email_sends_pairs_check
  CHECK (cardinality(recipients) > 0 AND cardinality(report_ids) > 0);

COMMENT ON COLUMN public.cw_report_email_sends.recipients IS
  'Every address the email was sent to (To, Cc, Bcc), lowercased and sorted.';
COMMENT ON COLUMN public.cw_report_email_sends.report_ids IS
  'The reports attached, as <template_id>:<dev_eui>, sorted. The email covers recipients x report_ids.';

DROP FUNCTION IF EXISTS public.cw_report_email_claim(bigint, uuid, text, text, integer, integer);

-- Claim one email before sending it. Returns {outcome, send_id, status,
-- claimed_at, host}; outcome is one of
--   claimed     send it, then call cw_report_email_mark(send_id, ...)
--   sent        this exact email was already sent for the period: skip
--   stale       this exact email was claimed over p_stale_after_seconds ago
--               and never marked: unknown whether it went out; never re-sent
--   busy        this exact email was claimed recently by another process: skip
--   overlap     another email of the period, sent or claimed, already carried
--               one of these reports to one of these recipients: do not send
--               (send_id etc. describe that email)
--   lease_lost  this process no longer holds the run's lease: send nothing
CREATE OR REPLACE FUNCTION public.cw_report_email_claim(
  p_run_id              bigint,
  p_lease_token         uuid,
  p_bundle_key          text,
  p_host                text,
  p_recipients          text[],
  p_report_ids          text[],
  p_stale_after_seconds integer DEFAULT 900
) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_run        public.cw_report_runs;
  v_send       public.cw_report_email_sends;
  v_recipients text[];
  v_reports    text[];
BEGIN
  SELECT array_agg(DISTINCT lower(btrim(x)) ORDER BY lower(btrim(x))) INTO v_recipients
    FROM unnest(p_recipients) AS x
   WHERE btrim(x) <> '';
  SELECT array_agg(DISTINCT btrim(x) ORDER BY btrim(x)) INTO v_reports
    FROM unnest(p_report_ids) AS x
   WHERE btrim(x) <> '';
  IF v_recipients IS NULL OR v_reports IS NULL THEN
    RAISE EXCEPTION 'cw_report_email_claim needs at least one recipient and one report id';
  END IF;

  SELECT * INTO v_run FROM public.cw_report_runs r
   WHERE r.id = p_run_id AND r.lease_token = p_lease_token AND r.status = 'running'
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'lease_lost');
  END IF;

  -- One claim at a time per period, across scopes, until this transaction
  -- ends: the checks below then see every other claim of the period.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    format('cw_report_email_claim|%s|%s|%s', v_run.schedule,
           extract(epoch FROM v_run.period_start)::bigint,
           extract(epoch FROM v_run.period_end)::bigint), 0));

  SELECT * INTO v_send FROM public.cw_report_email_sends s
   WHERE s.schedule = v_run.schedule AND s.period_start = v_run.period_start
     AND s.period_end = v_run.period_end AND s.bundle_key = p_bundle_key;
  IF FOUND AND v_send.status <> 'failed' THEN
    RETURN jsonb_build_object(
      'outcome', CASE
                   WHEN v_send.status = 'sent' THEN 'sent'
                   WHEN v_send.claimed_at < now() - make_interval(secs => p_stale_after_seconds) THEN 'stale'
                   ELSE 'busy'
                 END,
      'send_id', v_send.id, 'status', v_send.status,
      'claimed_at', v_send.claimed_at, 'host', v_send.host);
  END IF;

  SELECT * INTO v_send FROM public.cw_report_email_sends s
   WHERE s.schedule = v_run.schedule AND s.period_start = v_run.period_start
     AND s.period_end = v_run.period_end AND s.bundle_key <> p_bundle_key
     AND s.status IN ('claimed', 'sent')
     AND s.recipients && v_recipients
     AND s.report_ids && v_reports
   ORDER BY s.id
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'overlap', 'send_id', v_send.id, 'status', v_send.status,
                              'claimed_at', v_send.claimed_at, 'host', v_send.host);
  END IF;

  INSERT INTO public.cw_report_email_sends AS s
    (run_id, schedule, period_start, period_end, bundle_key, status, claimed_at, host,
     recipients_count, recipients, report_ids)
  VALUES
    (v_run.id, v_run.schedule, v_run.period_start, v_run.period_end, p_bundle_key, 'claimed', now(),
     p_host, cardinality(v_recipients), v_recipients, v_reports)
  ON CONFLICT ON CONSTRAINT cw_report_email_sends_bundle_key DO UPDATE
    SET status = 'claimed',
        run_id = EXCLUDED.run_id,
        claimed_at = now(),
        sent_at = NULL,
        host = EXCLUDED.host,
        recipients_count = EXCLUDED.recipients_count,
        recipients = EXCLUDED.recipients,
        report_ids = EXCLUDED.report_ids,
        attempts = s.attempts + 1,
        error = NULL
    WHERE s.status = 'failed'
  RETURNING s.* INTO v_send;

  IF NOT FOUND THEN
    -- Unreachable under the advisory lock: the row was absent or 'failed' above.
    RAISE EXCEPTION 'cw_report_email_claim: bundle % changed while the period was locked', p_bundle_key;
  END IF;
  RETURN jsonb_build_object('outcome', 'claimed', 'send_id', v_send.id, 'status', v_send.status,
                            'claimed_at', v_send.claimed_at, 'host', v_send.host);
END;
$$;

REVOKE ALL ON FUNCTION public.cw_report_email_claim(bigint, uuid, text, text, text[], text[], integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cw_report_email_claim(bigint, uuid, text, text, text[], text[], integer)
  TO service_role;

COMMIT;

-- =============================================================================
-- OPS (not run by this file)
-- =============================================================================
-- Emails claimed but never marked (CW-Reports lists them on every run of the
-- period and never re-sends their pairs):
--   SELECT id, schedule, period_start, host, claimed_at, recipients, report_ids
--     FROM public.cw_report_email_sends
--    WHERE status = 'claimed' AND claimed_at < now() - interval '15 minutes';
-- Then either
--   it did go out (the relay log or a recipient confirms):
--     UPDATE public.cw_report_email_sends SET status = 'sent', sent_at = claimed_at,
--            error = 'confirmed sent by <who>' WHERE id = <id> AND status = 'claimed';
--   or it did not: the next run of the period sends those pairs again:
--     UPDATE public.cw_report_email_sends SET status = 'failed',
--            error = 'confirmed not sent by <who>' WHERE id = <id> AND status = 'claimed';
--
-- Rollback (CW-Reports from the release that needs 047 then refuses to send,
-- so roll that back first):
--   BEGIN;
--   DROP FUNCTION IF EXISTS public.cw_report_email_claim(bigint, uuid, text, text, text[], text[], integer);
--   -- then re-run the cw_report_email_claim block, REVOKE and GRANT of 046
--   ALTER TABLE public.cw_report_email_sends DROP CONSTRAINT IF EXISTS cw_report_email_sends_pairs_check;
--   ALTER TABLE public.cw_report_email_sends DROP COLUMN IF EXISTS recipients, DROP COLUMN IF EXISTS report_ids;
--   COMMIT;
