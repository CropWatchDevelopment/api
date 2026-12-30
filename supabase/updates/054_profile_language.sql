-- =============================================================================
-- 054_profile_language.sql
-- The language of the app, saved with the account so it follows a person to a
-- new device. NULL = never picked: the app keeps the language of the device.
--
-- The languages are the app's (CropWatch project.inlang/settings.json) and the
-- API's (update-preferences.dto.ts). A new language is added in all three.
--
-- Additive and idempotent; no existing row changes.
-- Run BEFORE deploying the API that accepts `language`.
-- =============================================================================

BEGIN;

ALTER TABLE public.profile_preferences
  ADD COLUMN IF NOT EXISTS language text;

ALTER TABLE public.profile_preferences
  DROP CONSTRAINT IF EXISTS profile_preferences_language_check;
ALTER TABLE public.profile_preferences
  ADD CONSTRAINT profile_preferences_language_check
  CHECK (language IN ('ja', 'en', 'es', 'vi'));

COMMIT;

-- PostgREST learns the new column right away.
NOTIFY pgrst, 'reload schema';

-- Check:    SELECT language, count(*) FROM public.profile_preferences GROUP BY 1;
-- Rollback: ALTER TABLE public.profile_preferences DROP COLUMN language;
