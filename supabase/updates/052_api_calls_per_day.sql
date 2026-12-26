-- =============================================================================
-- 052_api_calls_per_day.sql
-- =============================================================================
-- Keeps how many API calls an account makes per day, for the Users tab of the
-- Admin page. 051 only keeps a total since counting began.
--
--  A) api_calls_per_day: one row per day for every count of 051. A day starts at
--     midnight in Japan. Ids and numbers only.
--  B) A trigger on api_call_allowance: when take_api_calls() adds calls to a
--     count, the trigger adds the same calls to the day.
--
-- No timer runs, and there are no foreign keys. An account adds at most 365 small
-- rows a year.
--
-- RLS enabled with no policies, anon/authenticated revoked (same posture as 051).
--
-- Locks: the trigger needs api_call_allowance for a moment, and calls wait for
-- that. With lock_timeout the file gives up instead of making them wait longer.
-- If it does, nothing has changed: run it again.
--
-- Re-runnable: running it again keeps the numbers.
-- Run after 051 and BEFORE deploying the API with GET /v1/admin/users. Without it
-- the Users tab lists the accounts, but not their requests.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '3s';

-- A) The calls of a day -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.api_calls_per_day (
  day           date    NOT NULL,
  -- The same id as in api_call_allowance: an account, or a customer.
  counted_for   uuid    NOT NULL,
  calls_made    integer NOT NULL,
  calls_refused integer NOT NULL,
  PRIMARY KEY (day, counted_for)
);

ALTER TABLE public.api_calls_per_day ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_calls_per_day FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.api_calls_per_day TO service_role;

COMMENT ON TABLE public.api_calls_per_day IS
  'API calls per day in Japan, per account and per customer. Filled by a trigger on api_call_allowance. See 052_api_calls_per_day.sql.';

-- B) Add to the day -----------------------------------------------------------
-- Calls never wait for each other here: whoever adds to a day already holds the
-- row of that count in api_call_allowance.
CREATE OR REPLACE FUNCTION public.add_api_calls_to_day() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.api_calls_per_day AS d (day, counted_for, calls_made, calls_refused)
  VALUES (
    (now() AT TIME ZONE 'Asia/Tokyo')::date,
    NEW.counted_for,
    NEW.calls_made - OLD.calls_made,
    NEW.calls_refused - OLD.calls_refused
  )
  ON CONFLICT (day, counted_for) DO UPDATE
     SET calls_made    = d.calls_made + excluded.calls_made,
         calls_refused = d.calls_refused + excluded.calls_refused;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.add_api_calls_to_day() FROM PUBLIC, anon, authenticated;

-- PostgREST: pick up the new table.
NOTIFY pgrst, 'reload schema';

-- Last, so that the lock is held as short as possible.
CREATE OR REPLACE TRIGGER add_api_calls_to_day
  AFTER UPDATE OF calls_made, calls_refused ON public.api_call_allowance
  FOR EACH ROW
  WHEN (NEW.calls_made > OLD.calls_made OR NEW.calls_refused > OLD.calls_refused)
  EXECUTE FUNCTION public.add_api_calls_to_day();

COMMIT;

-- =============================================================================
-- OPS (not run by this file)
-- =============================================================================
-- The calls of the last 7 days, per account:
--   SELECT d.day, u.email, d.calls_made, d.calls_refused
--     FROM public.api_calls_per_day d
--     JOIN auth.users u ON u.id = d.counted_for
--    WHERE d.day > (now() AT TIME ZONE 'Asia/Tokyo')::date - 7
--    ORDER BY d.day DESC, d.calls_made + d.calls_refused DESC;
--
-- Remove everything (the call limit of 051 keeps working):
--   DROP TRIGGER IF EXISTS add_api_calls_to_day ON public.api_call_allowance;
--   DROP FUNCTION IF EXISTS public.add_api_calls_to_day();
--   DROP TABLE IF EXISTS public.api_calls_per_day;
