/**
 * Migration: Prepared email coverage state v1
 *
 * Adds a tenant-scoped, rebuildable projection of the mailbox identities and
 * observed sync windows that are available to reply-state research. The table
 * never represents complete provider history; it records only the bounded
 * coverage that the sync ledger and locally materialized messages can prove.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.prepared_email_coverage_state (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  source_account_id UUID NULL REFERENCES public.integration_account(id) ON DELETE CASCADE,
  mailbox_identity_profile_id UUID NULL
    REFERENCES public.mailbox_identity_profile(id) ON DELETE SET NULL,
  identity_email TEXT NULL,
  identity_email_norm TEXT NULL,
  source_provider TEXT NULL,
  identity_role TEXT NOT NULL DEFAULT 'unclassified',
  role_source TEXT NOT NULL DEFAULT 'unclassified',
  is_owned_reply_identity BOOLEAN NOT NULL DEFAULT TRUE,
  account_status TEXT NOT NULL DEFAULT 'unlinked',
  mail_enabled BOOLEAN NULL,
  coverage_status TEXT NOT NULL,
  reply_search_coverage_status TEXT NOT NULL,
  freshness_status TEXT NOT NULL,
  negative_claim_scope TEXT NOT NULL DEFAULT 'none',
  range_mode TEXT NULL,
  full_history_requested BOOLEAN NOT NULL DEFAULT FALSE,
  sent_mail_included BOOLEAN NOT NULL DEFAULT FALSE,
  provider_result_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  message_count BIGINT NOT NULL DEFAULT 0,
  inbound_message_count BIGINT NOT NULL DEFAULT 0,
  outbound_message_count BIGINT NOT NULL DEFAULT 0,
  observed_from_at TIMESTAMPTZ NULL,
  observed_through_at TIMESTAMPTZ NULL,
  latest_successful_sync_at TIMESTAMPTZ NULL,
  latest_sync_run_id UUID NULL REFERENCES public.sync_run(id) ON DELETE SET NULL,
  latest_sync_run_status TEXT NULL,
  projection_version TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  dependency_revision TEXT NOT NULL,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  dependency_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  projected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_email_coverage_state_scope_unique UNIQUE (tenant_id, scope_key),
  CONSTRAINT prepared_email_coverage_state_identity_norm_check CHECK (
    identity_email_norm IS NULL OR identity_email_norm = lower(trim(identity_email_norm))
  ),
  CONSTRAINT prepared_email_coverage_state_identity_pair_check CHECK (
    (identity_email IS NULL) = (identity_email_norm IS NULL)
  ),
  CONSTRAINT prepared_email_coverage_state_role_check CHECK (
    identity_role IN ('business', 'private', 'billing', 'shared_alias', 'unclassified')
  ),
  CONSTRAINT prepared_email_coverage_state_role_source_check CHECK (
    role_source IN ('user_configured', 'provider_metadata', 'unclassified')
  ),
  CONSTRAINT prepared_email_coverage_state_account_status_check CHECK (
    account_status IN ('active', 'revoked', 'error', 'paused', 'unlinked', 'unknown')
  ),
  CONSTRAINT prepared_email_coverage_state_coverage_status_check CHECK (
    coverage_status IN (
      'not_configured',
      'not_started',
      'in_progress',
      'partial',
      'complete_for_observed_window',
      'stale',
      'failed',
      'paused',
      'revoked'
    )
  ),
  CONSTRAINT prepared_email_coverage_state_reply_status_check CHECK (
    reply_search_coverage_status IN (
      'unknown_insufficient_coverage',
      'partial_cross_account_coverage',
      'complete_for_observed_window'
    )
  ),
  CONSTRAINT prepared_email_coverage_state_freshness_check CHECK (
    freshness_status IN ('current', 'stale', 'unknown')
  ),
  CONSTRAINT prepared_email_coverage_state_negative_claim_scope_check CHECK (
    negative_claim_scope IN ('none', 'observed_window_only')
  ),
  CONSTRAINT prepared_email_coverage_state_range_mode_check CHECK (
    range_mode IS NULL OR range_mode IN ('all', 'months', 'future', 'unknown')
  ),
  CONSTRAINT prepared_email_coverage_state_counts_check CHECK (
    message_count >= 0
    AND inbound_message_count >= 0
    AND outbound_message_count >= 0
    AND inbound_message_count + outbound_message_count <= message_count
  ),
  CONSTRAINT prepared_email_coverage_state_window_check CHECK (
    observed_from_at IS NULL
    OR observed_through_at IS NULL
    OR observed_from_at <= observed_through_at
  ),
  CONSTRAINT prepared_email_coverage_state_source_revision_check CHECK (
    char_length(source_revision) = 64
  ),
  CONSTRAINT prepared_email_coverage_state_dependency_revision_check CHECK (
    char_length(dependency_revision) = 64
  ),
  CONSTRAINT prepared_email_coverage_state_source_refs_array_check CHECK (
    jsonb_typeof(source_refs_json) = 'array'
  ),
  CONSTRAINT prepared_email_coverage_state_dependency_refs_array_check CHECK (
    jsonb_typeof(dependency_refs_json) = 'array'
  ),
  CONSTRAINT prepared_email_coverage_state_coverage_object_check CHECK (
    jsonb_typeof(coverage_json) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_email_coverage_state_account
  ON public.prepared_email_coverage_state (tenant_id, source_account_id)
  WHERE source_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_prepared_email_coverage_state_reply_search
  ON public.prepared_email_coverage_state (
    tenant_id,
    is_owned_reply_identity,
    reply_search_coverage_status,
    observed_from_at,
    observed_through_at
  );

CREATE INDEX IF NOT EXISTS idx_prepared_email_coverage_state_invalidated
  ON public.prepared_email_coverage_state (tenant_id, invalidated_at)
  WHERE invalidated_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.prepared_email_coverage_state_touch_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prepared_email_coverage_state_touch_updated_at_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS prepared_email_coverage_state_set_updated_at_v1
  ON public.prepared_email_coverage_state;
CREATE TRIGGER prepared_email_coverage_state_set_updated_at_v1
BEFORE UPDATE ON public.prepared_email_coverage_state
FOR EACH ROW
EXECUTE FUNCTION public.prepared_email_coverage_state_touch_updated_at_v1();

ALTER TABLE public.prepared_email_coverage_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_email_coverage_state FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.prepared_email_coverage_state FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_email_coverage_state TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_email_coverage_state;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_email_coverage_state
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_email_coverage_state;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_email_coverage_state FROM sara_app;
DROP TRIGGER IF EXISTS prepared_email_coverage_state_set_updated_at_v1
  ON public.prepared_email_coverage_state;
DROP FUNCTION IF EXISTS public.prepared_email_coverage_state_touch_updated_at_v1();
DROP INDEX IF EXISTS public.idx_prepared_email_coverage_state_invalidated;
DROP INDEX IF EXISTS public.idx_prepared_email_coverage_state_reply_search;
DROP INDEX IF EXISTS public.idx_prepared_email_coverage_state_account;
DROP TABLE IF EXISTS public.prepared_email_coverage_state;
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
