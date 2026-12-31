-- sara-db-v2-ownership-transition: user-preferences-ui-locale-v1
ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS ui_locale varchar(16);

-- Both tables have FORCE RLS. Admit only the migration owner and only the rows required by this
-- deterministic backfill; all three policies are dropped before the transaction can commit.
CREATE POLICY sara_migration_admin_user_preferences_ui_locale_select_v1
ON public.user_preferences
FOR SELECT
TO sara_migration_admin
USING (ui_locale IS NULL OR ui_locale IN ('en', 'de'));

CREATE POLICY sara_migration_admin_user_preferences_ui_locale_update_v1
ON public.user_preferences
FOR UPDATE
TO sara_migration_admin
USING (ui_locale IS NULL)
WITH CHECK (ui_locale IN ('en', 'de'));

CREATE POLICY sara_migration_admin_user_profiles_ui_locale_select_v1
ON public.user_profiles
FOR SELECT
TO sara_migration_admin
USING (
  EXISTS (
    SELECT 1
    FROM public.user_preferences AS preferences
    WHERE preferences.user_id = user_profiles.user_id
      AND preferences.ui_locale IS NULL
  )
);

UPDATE public.user_preferences AS preferences
SET ui_locale = CASE
  WHEN lower(coalesce(profile.language, '')) LIKE 'de%' THEN 'de'
  ELSE 'en'
END
FROM public.user_profiles AS profile
WHERE profile.user_id = preferences.user_id
  AND preferences.ui_locale IS NULL;

UPDATE public.user_preferences
SET ui_locale = 'en'
WHERE ui_locale IS NULL;

DROP POLICY sara_migration_admin_user_preferences_ui_locale_update_v1
  ON public.user_preferences;
DROP POLICY sara_migration_admin_user_profiles_ui_locale_select_v1
  ON public.user_profiles;
DROP POLICY sara_migration_admin_user_preferences_ui_locale_select_v1
  ON public.user_preferences;

ALTER TABLE public.user_preferences
  ALTER COLUMN ui_locale SET DEFAULT 'en';

ALTER TABLE public.user_preferences
  ALTER COLUMN ui_locale SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_preferences_ui_locale_check'
  ) THEN
    ALTER TABLE public.user_preferences
      ADD CONSTRAINT user_preferences_ui_locale_check CHECK (ui_locale IN ('en', 'de'));
  END IF;
END $$;
