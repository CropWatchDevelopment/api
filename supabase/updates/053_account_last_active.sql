-- =============================================================================
-- 053_account_last_active.sql
-- =============================================================================
-- When each account last used CropWatch, for the Users tab of the Admin page.
-- auth.users.last_sign_in_at only moves at a new login, and people stay logged in
-- for weeks.
--
--  A) api_calls_per_day.last_call_at: the time of the last API call of that day.
--     Written with the calls themselves, so no call costs an extra write.
--  B) account_last_active(): per account, the latest of its last login, the last
--     time a login was renewed, and its last API call.
--
-- Days counted before this file keep last_call_at NULL. The renewed logins cover
-- the time before it, to within about an hour of use.
--
-- (B) is SECURITY DEFINER, because the API cannot read auth.sessions. It returns
-- ids and times only, and only service_role may run it.
--
-- Locks: with lock_timeout the file gives up instead of making calls wait. If it
-- does, nothing has changed: run it again.
--
-- Re-runnable. Run after 052 and BEFORE deploying the API that lists the last
-- activity. After re-running 052, run this file again: 052 puts back the trigger
-- function without the time.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '3s';

-- A) The time of the last call ------------------------------------------------
ALTER TABLE public.api_calls_per_day
  ADD COLUMN IF NOT EXISTS last_call_at timestamptz;

CREATE OR REPLACE FUNCTION public.add_api_calls_to_day() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.api_calls_per_day AS d (day, counted_for, calls_made, calls_refused, last_call_at)
  VALUES (
    (now() AT TIME ZONE 'Asia/Tokyo')::date,
    NEW.counted_for,
    NEW.calls_made - OLD.calls_made,
    NEW.calls_refused - OLD.calls_refused,
    now()
  )
  ON CONFLICT (day, counted_for) DO UPDATE
     SET calls_made    = d.calls_made + excluded.calls_made,
         calls_refused = d.calls_refused + excluded.calls_refused,
         last_call_at  = excluded.last_call_at;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.add_api_calls_to_day() FROM PUBLIC, anon, authenticated;

-- B) The last activity of every account ---------------------------------------
-- NULL: never logged in. greatest() skips NULLs.
CREATE OR REPLACE FUNCTION public.account_last_active()
RETURNS TABLE (user_id uuid, last_active_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT u.id, greatest(u.last_sign_in_at, s.renewed_at, c.called_at)
    FROM auth.users u
    LEFT JOIN (
      -- refreshed_at has no time zone; Supabase Auth writes it in UTC.
      SELECT x.user_id, max(greatest(x.created_at, x.refreshed_at AT TIME ZONE 'UTC')) AS renewed_at
        FROM auth.sessions x
       GROUP BY x.user_id
    ) s ON s.user_id = u.id
    LEFT JOIN (
      SELECT d.counted_for, max(d.last_call_at) AS called_at
        FROM public.api_calls_per_day d
       GROUP BY d.counted_for
    ) c ON c.counted_for = u.id
$$;

REVOKE ALL ON FUNCTION public.account_last_active() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_last_active() TO service_role;

-- PostgREST: pick up the new column and function.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- =============================================================================
-- OPS (not run by this file)
-- =============================================================================
-- Who used CropWatch last:
--   SELECT u.email, a.last_active_at AT TIME ZONE 'Asia/Tokyo' AS japan_time
--     FROM public.account_last_active() a
--     JOIN auth.users u ON u.id = a.user_id
--    ORDER BY a.last_active_at DESC NULLS LAST;
--
-- Remove everything (the Users tab then shows no last activity):
--   DROP FUNCTION IF EXISTS public.account_last_active();
--   Run 052 again, which puts back the trigger function without the time, then:
--   ALTER TABLE public.api_calls_per_day DROP COLUMN IF EXISTS last_call_at;
