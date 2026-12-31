/**
 * Multi-tenant security foundation v1.
 *
 * Adds DB-backed platform admins, tenant memberships, invite records, safer
 * signup/profile defaults, heartbeat default-off behavior, and immediate REST
 * hardening for sensitive derived tenant tables.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'user',
  assigned_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_roles_role_check CHECK (role IN ('admin', 'user', 'viewer')),
  CONSTRAINT user_roles_user_tenant_unique UNIQUE (user_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON user_roles(user_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_tenant_id ON user_roles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_role ON user_roles(role);

INSERT INTO user_roles (user_id, tenant_id, role, assigned_at)
SELECT DISTINCT ON (up.user_id, up.tenant_id)
  up.user_id,
  up.tenant_id,
  CASE WHEN up.role IN ('admin', 'user', 'viewer') THEN up.role ELSE 'user' END AS role,
  COALESCE(up.created_at, NOW())
FROM user_profiles up
WHERE up.user_id IS NOT NULL
  AND up.tenant_id IS NOT NULL
ON CONFLICT (user_id, tenant_id) DO UPDATE
SET role = EXCLUDED.role;

CREATE TABLE IF NOT EXISTS tenant_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  token_hash TEXT NOT NULL UNIQUE,
  invited_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  accepted_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  accepted_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tenant_invitations_role_check CHECK (role IN ('admin', 'user', 'viewer')),
  CONSTRAINT tenant_invitations_email_lower CHECK (email = lower(email)),
  CONSTRAINT tenant_invitations_not_expired_on_create CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_tenant_invitations_tenant_email
  ON tenant_invitations(tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_tenant_invitations_token_hash
  ON tenant_invitations(token_hash);
CREATE INDEX IF NOT EXISTS idx_tenant_invitations_pending
  ON tenant_invitations(tenant_id, email, expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

ALTER TABLE IF EXISTS integration_account
  ALTER COLUMN heartbeat_sync_enabled SET DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_profiles_user_id_unique
  ON user_profiles(user_id);

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  v_tenant_id UUID := NULL;
  v_full_name TEXT;
BEGIN
  IF NEW.raw_user_meta_data ? 'tenant_id' THEN
    BEGIN
      v_tenant_id := NULLIF(NEW.raw_user_meta_data->>'tenant_id', '')::UUID;
    EXCEPTION WHEN invalid_text_representation THEN
      v_tenant_id := NULL;
    END;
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
$$ LANGUAGE plpgsql SECURITY DEFINER;

UPDATE auth.users au
SET raw_app_meta_data = jsonb_set(
  COALESCE(au.raw_app_meta_data, '{}'::jsonb),
  '{tenant_id}',
  to_jsonb(up.tenant_id::text),
  true
)
FROM user_profiles up
WHERE up.user_id = au.id
  AND up.tenant_id IS NOT NULL
  AND COALESCE(au.raw_app_meta_data->>'tenant_id', '') <> up.tenant_id::text;

ALTER TABLE platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admins FORCE ROW LEVEL SECURITY;
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_roles FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_admins_service_role ON platform_admins;
CREATE POLICY platform_admins_service_role ON platform_admins
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS user_roles_self_read ON user_roles;
CREATE POLICY user_roles_self_read ON user_roles
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS user_roles_service_role ON user_roles;
CREATE POLICY user_roles_service_role ON user_roles
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS tenant_invitations_service_role ON tenant_invitations;
CREATE POLICY tenant_invitations_service_role ON tenant_invitations
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DO $$
DECLARE
  target_table_name TEXT;
  tenant_column_exists BOOLEAN;
BEGIN
  FOREACH target_table_name IN ARRAY ARRAY[
    'hat_discovery_bundle',
    'ai_knowledge_evidence',
    'prepared_object_evidence',
    'object_enrichment_job',
    'ai_knowledge_link',
    'ai_knowledge_record',
    'prepared_object_item',
    'email_semantic',
    'email_lane_d_result',
    'communication_workstream',
    'email_qualification',
    'agent_session_step',
    'object_ref',
    'prepared_object_projection',
    'prepared_object_metadata',
    'source_entity_link',
    'participant_graph_edge',
    'prepared_object_field',
    'agent_session_context_block',
    'ai_knowledge_embedding',
    'ai_knowledge_embedding_batch_item',
    'ai_knowledge_job',
    'agent_session_event',
    'source_text_segment',
    'agent_session_pending_event',
    'agent_session_run'
  ]
  LOOP
    IF to_regclass('public.' || target_table_name) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', target_table_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', target_table_name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target_table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', target_table_name);

    EXECUTE format(
      'DROP POLICY IF EXISTS %I_service_role_scope ON public.%I',
      target_table_name,
      target_table_name
    );
    EXECUTE format(
      'CREATE POLICY %I_service_role_scope ON public.%I FOR ALL TO service_role USING (auth.role() = ''service_role'') WITH CHECK (auth.role() = ''service_role'')',
      target_table_name,
      target_table_name
    );

    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = target_table_name
        AND column_name = 'tenant_id'
    )
    INTO tenant_column_exists;

    IF tenant_column_exists THEN
      EXECUTE format(
        'DROP POLICY IF EXISTS %I_app_tenant_scope ON public.%I',
        target_table_name,
        target_table_name
      );
      EXECUTE format(
        'CREATE POLICY %I_app_tenant_scope ON public.%I FOR ALL TO authenticated USING (tenant_id::text = current_setting(''app.current_tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.current_tenant_id'', true))',
        target_table_name,
        target_table_name
      );
    END IF;
  END LOOP;
END $$;
`

export const down = `
ALTER TABLE IF EXISTS integration_account
  ALTER COLUMN heartbeat_sync_enabled SET DEFAULT TRUE;

DROP TABLE IF EXISTS tenant_invitations;
DROP TABLE IF EXISTS platform_admins;
DROP TABLE IF EXISTS user_roles;
`
