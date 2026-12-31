/**
 * Tenant/auth hardening and spam-lane readiness.
 *
 * Keeps the live worker runtime connector-only while making tenant metadata and
 * spam discovery/claim semantics ready for a future explicit spam-lane canary.
 */

export const up = `
-- Future public objects must not become directly readable/writable through
-- Supabase REST roles by default. Existing intentional grants are left intact.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

DO $default_privileges$
DECLARE
  target_role TEXT;
BEGIN
  FOREACH target_role IN ARRAY ARRAY['postgres', 'supabase_admin']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target_role) THEN
      BEGIN
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated', target_role);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated', target_role);
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated', target_role);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipping default privilege changes for role %: insufficient privilege', target_role;
      END;
    END IF;
  END LOOP;
END
$default_privileges$;

-- Auth app metadata is canonical, but mirror tenant_id back into user metadata
-- so old clients cannot keep carrying a stale tenant identifier indefinitely.
UPDATE auth.users au
SET
  raw_app_meta_data = jsonb_set(
    COALESCE(au.raw_app_meta_data, '{}'::jsonb),
    '{tenant_id}',
    to_jsonb(up.tenant_id::text),
    true
  ),
  raw_user_meta_data = jsonb_set(
    COALESCE(au.raw_user_meta_data, '{}'::jsonb),
    '{tenant_id}',
    to_jsonb(up.tenant_id::text),
    true
  )
FROM public.user_profiles up
WHERE up.user_id = au.id
  AND up.tenant_id IS NOT NULL
  AND (
    COALESCE(au.raw_app_meta_data->>'tenant_id', '') <> up.tenant_id::text
    OR COALESCE(au.raw_user_meta_data->>'tenant_id', '') <> up.tenant_id::text
  );

DO $profile_guard$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.user_profiles up
    LEFT JOIN public.tenant t ON t.id = up.tenant_id
    WHERE up.tenant_id IS NULL
       OR t.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot harden user_profiles.tenant_id: null or orphan tenant rows exist';
  END IF;
END
$profile_guard$;

DO $profile_fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.user_profiles'::regclass
      AND conname = 'user_profiles_tenant_id_fkey'
  ) THEN
    ALTER TABLE public.user_profiles
      ADD CONSTRAINT user_profiles_tenant_id_fkey
      FOREIGN KEY (tenant_id)
      REFERENCES public.tenant(id)
      ON DELETE RESTRICT
      NOT VALID;
  END IF;
END
$profile_fk$;

ALTER TABLE public.user_profiles VALIDATE CONSTRAINT user_profiles_tenant_id_fkey;
ALTER TABLE public.user_profiles ALTER COLUMN tenant_id SET NOT NULL;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  v_tenant_id UUID := NULL;
  v_full_name TEXT;
BEGIN
  BEGIN
    v_tenant_id := NULLIF(
      COALESCE(
        NEW.raw_app_meta_data->>'tenant_id',
        NEW.raw_user_meta_data->>'tenant_id'
      ),
      ''
    )::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    v_tenant_id := NULL;
  END;

  IF v_tenant_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = v_tenant_id) THEN
    RAISE EXCEPTION 'Cannot create user profile without a valid tenant_id';
  END IF;

  v_full_name := COALESCE(
    NEW.raw_user_meta_data->>'full_name',
    NEW.raw_user_meta_data->>'name',
    split_part(NEW.email, '@', 1)
  );

  INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id)
  VALUES (NEW.id, NEW.id, NEW.email, v_full_name, v_tenant_id)
  ON CONFLICT (user_id) DO UPDATE
  SET
    email = EXCLUDED.email,
    full_name = COALESCE(public.user_profiles.full_name, EXCLUDED.full_name),
    tenant_id = COALESCE(public.user_profiles.tenant_id, EXCLUDED.tenant_id),
    updated_at = NOW();

  INSERT INTO public.user_preferences (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DO $focused_policies$
DECLARE
  target_table_name TEXT;
BEGIN
  FOREACH target_table_name IN ARRAY ARRAY[
    'object_ref',
    'prepared_object_metadata',
    'source_text_segment',
    'ai_knowledge_record',
    'hat_discovery_bundle'
  ]
  LOOP
    IF to_regclass('public.' || target_table_name) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', target_table_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', target_table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_app_tenant_scope ON public.%I', target_table_name, target_table_name);
  END LOOP;
END
$focused_policies$;

CREATE OR REPLACE FUNCTION public.heartbeat_claim_spam_lease(
  p_tenant_id UUID,
  p_message_id UUID,
  p_worker_id TEXT,
  p_lease_duration_seconds INTEGER DEFAULT 120
) RETURNS JSONB AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lease_until TIMESTAMPTZ := v_now + (p_lease_duration_seconds || ' seconds')::INTERVAL;
BEGIN
  UPDATE public.email_message
  SET
    spam_state = 'processing',
    spam_lease_until = v_lease_until,
    spam_lease_owner = p_worker_id
  WHERE id = p_message_id
    AND tenant_id = p_tenant_id
    AND deleted_at IS NULL
    AND sync_state = 'active'
    AND (
      spam_state = 'pending'
      OR (
        spam_state = 'error'
        AND spam_next_retry_at IS NOT NULL
        AND spam_next_retry_at <= v_now
      )
    )
    AND (
      spam_lease_until IS NULL
      OR spam_lease_until < v_now
    );

  IF FOUND THEN
    RETURN jsonb_build_object(
      'claimed', TRUE,
      'lease_until', v_lease_until
    );
  END IF;

  RETURN jsonb_build_object(
    'claimed', FALSE,
    'reason', 'not_due_or_already_claimed'
  );
END;
$$ LANGUAGE plpgsql;
`

export const down = `
ALTER TABLE IF EXISTS public.user_profiles ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE IF EXISTS public.user_profiles DROP CONSTRAINT IF EXISTS user_profiles_tenant_id_fkey;
`
