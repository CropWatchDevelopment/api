-- =============================================================================
-- 051_api_call_allowance.sql
-- =============================================================================
-- Counts API calls, so the API can refuse an account that makes too many.
--
-- A count holds up to 3,000 calls. Every call takes one, and 50 are added every
-- 15 minutes, up to 3,000 again. While a count is empty, its calls are refused.
--
--  * Every account has a count of its own.
--  * The accounts that were given access to a customer's sensors also have one
--    together, so another account does not bring more calls. The owner of the
--    sensors is not in it: the others can't use up the owner's calls.
--  * CropWatch staff see everybody's sensors, so they only have their own count.
--
-- No timer runs. The calls to add are worked out when the next call arrives. The
-- numbers live in the API (call-allowance.service.ts) and are passed in, so
-- changing them needs no SQL.
--
-- Why in the database: Vercel runs several copies of the API, each with its own
-- memory. A count kept there starts over with every new copy.
--
--  A) api_call_allowance: one row per count, with ids and numbers only.
--  B) api_call_customer(): the customer whose sensors an account was given.
--  C) take_api_calls(): takes calls from an account, as many as are left.
--
-- Changes no existing table, and has no foreign keys to one.
--
-- RLS enabled with no policies, anon/authenticated revoked, functions executable
-- by service_role only (same posture as 016, 042 and 046).
--
-- Re-runnable: running it again keeps the counts.
-- Run BEFORE setting API_CALL_ALLOWANCE in Vercel. Running it early is safe: until
-- then nothing uses it. Without it the API lets every call through.
-- =============================================================================

BEGIN;

-- A) The counts ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.api_call_allowance (
  -- An account (auth.users.id), or for a shared count the customer
  -- (organizations.id).
  counted_for   uuid        PRIMARY KEY,
  calls_left    integer     NOT NULL,
  refilled_at   timestamptz NOT NULL,
  calls_made    bigint      NOT NULL DEFAULT 0,
  -- While the API only counts, these are the calls it would have refused.
  calls_refused bigint      NOT NULL DEFAULT 0,
  counted_since timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.api_call_allowance ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_call_allowance FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.api_call_allowance TO service_role;

COMMENT ON TABLE public.api_call_allowance IS
  'API calls left per account and per customer, taken by take_api_calls(). See 051_api_call_allowance.sql.';

-- B) Whose shared count an account uses ---------------------------------------
-- The customer that owns most of the sensors the account can read, by the rules
-- the API reads them with (access.service.ts). NULL for the owner, and for an
-- account that reads no sensors.
CREATE OR REPLACE FUNCTION public.api_call_customer(p_user_id uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT most.org_id
    FROM (
      SELECT d.org_id,
             coalesce(bool_or(m.role = 'owner' AND m.org_id = d.org_id), false) AS is_owner
        FROM public.cw_devices d
        LEFT JOIN public.organizations o
          ON o.id = d.org_id
        LEFT JOIN public.organization_members m
          ON m.user_id = p_user_id AND m.status = 'active'
         AND m.org_id IN (d.org_id, o.parent_org_id)
        LEFT JOIN public.cw_device_owners s
          ON s.user_id = p_user_id AND s.dev_eui = d.dev_eui
        LEFT JOIN public.cw_location_owners l
          ON l.user_id = p_user_id AND l.location_id = d.location_id AND l.is_active
       WHERE d.user_id = p_user_id
          OR m.role IN ('owner', 'manager')
          -- A share on the sensor goes before one on its location. 5 is disabled.
          OR coalesce(s.permission_level, l.permission_level) < 5
       GROUP BY d.org_id
       ORDER BY count(*) DESC, d.org_id
       LIMIT 1
    ) most
   WHERE NOT most.is_owner
$$;

-- C) Take calls ---------------------------------------------------------------
-- p_refused: calls the API refused for this account since it last asked. It
-- answers those from memory, so this is how they reach calls_refused.
CREATE OR REPLACE FUNCTION public.take_api_calls(
  p_user_id       uuid,
  p_staff         boolean,
  p_calls         integer,
  p_refused       integer,
  p_max           integer,
  p_refill        integer,
  p_shared_max    integer,
  p_shared_refill integer,
  p_every_seconds integer
) RETURNS TABLE (taken integer, remaining integer, refill_in_seconds integer)
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  v_every    interval := make_interval(secs => p_every_seconds);
  v_customer uuid;
  v_now      timestamptz;
BEGIN
  -- Not waiting for the disk keeps the rows locked for less time. A crash can
  -- lose the last moment of counts, which does no harm.
  SET LOCAL synchronous_commit = off;

  IF NOT p_staff THEN
    v_customer := public.api_call_customer(p_user_id);
  END IF;

  INSERT INTO public.api_call_allowance (counted_for, calls_left, refilled_at)
  SELECT c.id, c.max, clock_timestamp()
    FROM (VALUES (p_user_id, p_max), (v_customer, p_shared_max)) c (id, max)
   WHERE c.id IS NOT NULL
  ON CONFLICT (counted_for) DO NOTHING;

  -- The locks are what lets several copies of the API share a count. The
  -- account's own row always goes first, so two calls never wait for each other.
  PERFORM 1 FROM public.api_call_allowance a
    WHERE a.counted_for IN (p_user_id, v_customer)
    ORDER BY a.counted_for <> p_user_id
      FOR UPDATE;
  v_now := clock_timestamp();

  -- Add the rounds that have passed. Whole rounds only, so 50 calls are added
  -- together, not one every 18 seconds.
  UPDATE public.api_call_allowance a
     SET calls_left  = least(c.max, a.calls_left + c.refill * floor(extract(epoch FROM v_now - a.refilled_at) / p_every_seconds)),
         refilled_at = a.refilled_at + v_every * floor(extract(epoch FROM v_now - a.refilled_at) / p_every_seconds)
    FROM (VALUES (p_user_id, p_max, p_refill),
                 (v_customer, p_shared_max, p_shared_refill)) c (id, max, refill)
   WHERE a.counted_for = c.id
     AND a.refilled_at <= v_now - v_every;

  SELECT least(p_calls, min(a.calls_left)) INTO taken
    FROM public.api_call_allowance a
   WHERE a.counted_for IN (p_user_id, v_customer);

  WITH used AS (
    UPDATE public.api_call_allowance a
       SET calls_left    = a.calls_left - taken,
           calls_made    = a.calls_made + taken,
           calls_refused = a.calls_refused + p_refused + p_calls - taken
     WHERE a.counted_for IN (p_user_id, v_customer)
    RETURNING a.calls_left, a.refilled_at
  )
  -- With an empty count, the time until every empty one has calls again.
  SELECT min(u.calls_left),
         ceil(extract(epoch FROM
           coalesce(max(u.refilled_at) FILTER (WHERE u.calls_left = 0), min(u.refilled_at))
           + v_every - v_now))
    INTO remaining, refill_in_seconds
    FROM used u;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION public.api_call_customer(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_call_customer(uuid)
  TO service_role;
REVOKE ALL ON FUNCTION public.take_api_calls(uuid, boolean, integer, integer, integer, integer, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.take_api_calls(uuid, boolean, integer, integer, integer, integer, integer, integer, integer)
  TO service_role;

-- PostgREST: pick up the new functions.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- =============================================================================
-- OPS (not run by this file)
-- =============================================================================
-- Which accounts call the most, and the customer they share a count with:
--   SELECT u.email, a.calls_made, a.calls_refused, a.calls_left, a.counted_since,
--          o.name AS shares_with, s.calls_left AS shared_calls_left
--     FROM public.api_call_allowance a
--     JOIN auth.users u ON u.id = a.counted_for
--     LEFT JOIN public.organizations o ON o.id = public.api_call_customer(u.id)
--     LEFT JOIN public.api_call_allowance s ON s.counted_for = o.id
--    ORDER BY a.calls_made + a.calls_refused DESC LIMIT 20;
--
-- Start every count over:
--   TRUNCATE public.api_call_allowance;
--
-- Remove everything (set API_CALL_ALLOWANCE=off in Vercel first):
--   DROP FUNCTION IF EXISTS public.take_api_calls(uuid, boolean, integer, integer, integer, integer, integer, integer, integer);
--   DROP FUNCTION IF EXISTS public.api_call_customer(uuid);
--   DROP TABLE IF EXISTS public.api_call_allowance;
