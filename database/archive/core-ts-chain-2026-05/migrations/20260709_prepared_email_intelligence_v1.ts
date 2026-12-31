/**
 * Migration: Prepared email intelligence v1
 *
 * Adds a small, tenant-scoped derived-data layer for source-backed email
 * signals. Canonical email, thread, Rspamd, Email Gate, and PreparedEmail
 * tables remain the owners of their respective facts. These tables only hold
 * versioned, rebuildable projections and user-configured mailbox roles.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.mailbox_identity_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_account_id UUID NULL REFERENCES public.integration_account(id) ON DELETE SET NULL,
  identity_email TEXT NOT NULL,
  identity_email_norm TEXT NOT NULL,
  identity_role TEXT NOT NULL DEFAULT 'unclassified',
  role_source TEXT NOT NULL DEFAULT 'unclassified',
  is_owned_reply_identity BOOLEAN NOT NULL DEFAULT TRUE,
  source_hash TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mailbox_identity_profile_role_check CHECK (
    identity_role IN ('business', 'private', 'billing', 'shared_alias', 'unclassified')
  ),
  CONSTRAINT mailbox_identity_profile_role_source_check CHECK (
    role_source IN ('user_configured', 'provider_metadata', 'unclassified')
  ),
  CONSTRAINT mailbox_identity_profile_email_norm_check CHECK (
    identity_email_norm = lower(trim(identity_email_norm))
  ),
  CONSTRAINT mailbox_identity_profile_metadata_object CHECK (
    jsonb_typeof(metadata_json) = 'object'
  ),
  CONSTRAINT mailbox_identity_profile_unique UNIQUE (tenant_id, identity_email_norm)
);

CREATE INDEX IF NOT EXISTS idx_mailbox_identity_profile_account
  ON public.mailbox_identity_profile (tenant_id, source_account_id)
  WHERE source_account_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.prepared_object_signal (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES public.object_ref(id) ON DELETE CASCADE,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  signal_version TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  confidence_kind TEXT NOT NULL,
  confidence_score DOUBLE PRECISION NULL,
  value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  dependency_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_object_signal_status_check CHECK (
    status IN ('active', 'stale', 'blocked_by_policy')
  ),
  CONSTRAINT prepared_object_signal_confidence_kind_check CHECK (
    confidence_kind IN ('deterministic', 'model_hint', 'heuristic')
  ),
  CONSTRAINT prepared_object_signal_confidence_bounds CHECK (
    confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 1)
  ),
  CONSTRAINT prepared_object_signal_value_object CHECK (jsonb_typeof(value_json) = 'object'),
  CONSTRAINT prepared_object_signal_source_refs_array CHECK (jsonb_typeof(source_refs_json) = 'array'),
  CONSTRAINT prepared_object_signal_dependency_refs_array CHECK (
    jsonb_typeof(dependency_refs_json) = 'array'
  ),
  CONSTRAINT prepared_object_signal_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT prepared_object_signal_current_unique UNIQUE (
    tenant_id,
    object_ref_id,
    signal_key,
    signal_version
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_object_signal_object
  ON public.prepared_object_signal (tenant_id, object_ref_id, signal_key, prepared_at DESC);

CREATE INDEX IF NOT EXISTS idx_prepared_object_signal_active_key
  ON public.prepared_object_signal (tenant_id, signal_key, prepared_at DESC)
  WHERE status = 'active';

CREATE OR REPLACE FUNCTION public.mailbox_identity_profile_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prepared_object_signal_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mailbox_identity_profile_set_updated_at ON public.mailbox_identity_profile;
CREATE TRIGGER mailbox_identity_profile_set_updated_at
BEFORE UPDATE ON public.mailbox_identity_profile
FOR EACH ROW
EXECUTE FUNCTION public.mailbox_identity_profile_touch_updated_at();

DROP TRIGGER IF EXISTS prepared_object_signal_set_updated_at ON public.prepared_object_signal;
CREATE TRIGGER prepared_object_signal_set_updated_at
BEFORE UPDATE ON public.prepared_object_signal
FOR EACH ROW
EXECUTE FUNCTION public.prepared_object_signal_touch_updated_at();

ALTER TABLE public.mailbox_identity_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mailbox_identity_profile FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_object_signal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_object_signal FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.mailbox_identity_profile TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_object_signal TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.mailbox_identity_profile;
CREATE POLICY sara_app_tenant_isolation ON public.mailbox_identity_profile
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_object_signal;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_object_signal
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_object_signal;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.mailbox_identity_profile;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_object_signal FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.mailbox_identity_profile FROM sara_app;
DROP TRIGGER IF EXISTS prepared_object_signal_set_updated_at ON public.prepared_object_signal;
DROP TRIGGER IF EXISTS mailbox_identity_profile_set_updated_at ON public.mailbox_identity_profile;
DROP FUNCTION IF EXISTS public.prepared_object_signal_touch_updated_at();
DROP FUNCTION IF EXISTS public.mailbox_identity_profile_touch_updated_at();
DROP INDEX IF EXISTS public.idx_prepared_object_signal_active_key;
DROP INDEX IF EXISTS public.idx_prepared_object_signal_object;
DROP INDEX IF EXISTS public.idx_mailbox_identity_profile_account;
DROP TABLE IF EXISTS public.prepared_object_signal;
DROP TABLE IF EXISTS public.mailbox_identity_profile;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
