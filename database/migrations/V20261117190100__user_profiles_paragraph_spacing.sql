-- One personal paragraph-spacing preference for editor and outgoing mail.
-- Existing table owner (sara_migration_admin), grants and forced RLS remain unchanged.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.user_profiles
  ADD COLUMN paragraph_spacing text NOT NULL DEFAULT 'small'
    CONSTRAINT user_profiles_paragraph_spacing_check
      CHECK (paragraph_spacing IN ('none', 'small', 'large'));

COMMENT ON COLUMN public.user_profiles.paragraph_spacing IS
  'Personal outgoing email paragraph spacing: none=0px, small=8px, large=16px.';
