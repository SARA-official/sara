/**
 * Private avatar storage v1.
 *
 * Treats avatars as tenant data: stores stable protected app URLs in public
 * tables, tracks private storage paths separately, and removes public Storage
 * access for the avatars bucket. Existing row timestamps are intentionally not
 * rewritten by this migration or the companion backfill script.
 */

export const up = `
ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS avatar_storage_bucket TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS avatar_content_type TEXT,
  ADD COLUMN IF NOT EXISTS avatar_uploaded_at TIMESTAMPTZ;

ALTER TABLE public.person
  ADD COLUMN IF NOT EXISTS avatar_storage_bucket TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS avatar_content_type TEXT,
  ADD COLUMN IF NOT EXISTS avatar_uploaded_at TIMESTAMPTZ;

ALTER TABLE public.agent
  ADD COLUMN IF NOT EXISTS avatar_storage_bucket TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS avatar_content_type TEXT,
  ADD COLUMN IF NOT EXISTS avatar_uploaded_at TIMESTAMPTZ;

ALTER TABLE public.agent_user_override
  ADD COLUMN IF NOT EXISTS avatar_storage_bucket TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS avatar_content_type TEXT,
  ADD COLUMN IF NOT EXISTS avatar_uploaded_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_user_profiles_avatar_storage
  ON public.user_profiles (tenant_id, user_id)
  WHERE avatar_storage_path IS NOT NULL;

DROP VIEW IF EXISTS public.contact;
CREATE VIEW public.contact AS
 SELECT
    id,
    tenant_id,
    title_before,
    first_name,
    last_name,
    title_after,
    gender,
    formality,
    nickname,
    avatar_url,
    avatar_storage_bucket,
    avatar_storage_path,
    avatar_content_type,
    avatar_uploaded_at,
    contacts,
    notes,
    metadata,
    linkedin_url,
    preferred_language,
    tags,
    created_at,
    updated_at
  FROM public.person;
ALTER VIEW public.contact SET (security_invoker = true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact TO sara_app;

CREATE INDEX IF NOT EXISTS idx_person_avatar_storage
  ON public.person (tenant_id, id)
  WHERE avatar_storage_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_avatar_storage
  ON public.agent (tenant_id, id)
  WHERE avatar_storage_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_user_override_avatar_storage
  ON public.agent_user_override (tenant_id, agent_id)
  WHERE avatar_storage_path IS NOT NULL;

UPDATE storage.buckets
SET public = false
WHERE id = 'avatars';

DROP POLICY IF EXISTS "Public can view avatars" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can upload avatars" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can update own avatars" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can delete own avatars" ON storage.objects;
DROP POLICY IF EXISTS "Avatars: Public read access" ON storage.objects;
DROP POLICY IF EXISTS "Avatars: Authenticated upload" ON storage.objects;
DROP POLICY IF EXISTS "Avatars: Update own objects" ON storage.objects;
DROP POLICY IF EXISTS "Avatars: Delete own objects" ON storage.objects;
DROP POLICY IF EXISTS "Avatars: Service role full access" ON storage.objects;

CREATE POLICY "Avatars: Service role full access"
ON storage.objects FOR ALL
TO service_role
USING (bucket_id = 'avatars')
WITH CHECK (bucket_id = 'avatars');
`

export const down = `
DROP POLICY IF EXISTS "Avatars: Service role full access" ON storage.objects;

UPDATE storage.buckets
SET public = true
WHERE id = 'avatars';

DROP INDEX IF EXISTS public.idx_agent_user_override_avatar_storage;
DROP INDEX IF EXISTS public.idx_agent_avatar_storage;
DROP INDEX IF EXISTS public.idx_person_avatar_storage;
DROP INDEX IF EXISTS public.idx_user_profiles_avatar_storage;

ALTER TABLE public.agent_user_override
  DROP COLUMN IF EXISTS avatar_uploaded_at,
  DROP COLUMN IF EXISTS avatar_content_type,
  DROP COLUMN IF EXISTS avatar_storage_path,
  DROP COLUMN IF EXISTS avatar_storage_bucket;

ALTER TABLE public.agent
  DROP COLUMN IF EXISTS avatar_uploaded_at,
  DROP COLUMN IF EXISTS avatar_content_type,
  DROP COLUMN IF EXISTS avatar_storage_path,
  DROP COLUMN IF EXISTS avatar_storage_bucket;

DROP VIEW IF EXISTS public.contact;
CREATE VIEW public.contact AS
 SELECT
    id,
    tenant_id,
    title_before,
    first_name,
    last_name,
    title_after,
    gender,
    formality,
    nickname,
    avatar_url,
    contacts,
    notes,
    metadata,
    linkedin_url,
    preferred_language,
    tags,
    created_at,
    updated_at
  FROM public.person;
ALTER VIEW public.contact SET (security_invoker = true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact TO sara_app;

ALTER TABLE public.person
  DROP COLUMN IF EXISTS avatar_uploaded_at,
  DROP COLUMN IF EXISTS avatar_content_type,
  DROP COLUMN IF EXISTS avatar_storage_path,
  DROP COLUMN IF EXISTS avatar_storage_bucket;

ALTER TABLE public.user_profiles
  DROP COLUMN IF EXISTS avatar_uploaded_at,
  DROP COLUMN IF EXISTS avatar_content_type,
  DROP COLUMN IF EXISTS avatar_storage_path,
  DROP COLUMN IF EXISTS avatar_storage_bucket;
`
