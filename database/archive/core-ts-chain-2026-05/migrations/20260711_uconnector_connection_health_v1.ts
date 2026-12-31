/**
 * Migration: uConnector verified connection health v1
 *
 * Discovery and credential storage are not proof that a provider can be read.
 * These additive fields keep authentication verification explicit, revisioned,
 * and invalidated whenever credentials or transport configuration changes.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE public.uconnector_connection
  ADD COLUMN IF NOT EXISTS auth_value_template TEXT NULL,
  ADD COLUMN IF NOT EXISTS credential_revision INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auth_state TEXT NOT NULL DEFAULT 'missing',
  ADD COLUMN IF NOT EXISTS auth_verified_revision INTEGER NULL,
  ADD COLUMN IF NOT EXISTS auth_config_fingerprint TEXT NULL,
  ADD COLUMN IF NOT EXISTS auth_verified_config_fingerprint TEXT NULL,
  ADD COLUMN IF NOT EXISTS auth_verified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS auth_stale_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS health_checked_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS health_probe_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS health_error_json JSONB NULL;

UPDATE public.uconnector_connection
SET credential_revision = CASE WHEN credential_api_key_id IS NULL THEN 0 ELSE 1 END,
    auth_state = CASE WHEN credential_api_key_id IS NULL THEN 'missing' ELSE 'unverified' END,
    auth_verified_revision = NULL,
    auth_verified_at = NULL,
    auth_stale_at = NULL,
    health_checked_at = NULL,
    health_probe_json = '{}'::jsonb,
    health_error_json = NULL,
    status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'draft' END,
    status_message = CASE
      WHEN status = 'paused' THEN status_message
      WHEN credential_api_key_id IS NULL THEN 'Credentials are required before verification.'
      ELSE 'Connection requires a protected authenticated read verification.'
    END;

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_state_check;
ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_auth_state_check CHECK (
    auth_state IN (
      'missing',
      'unverified',
      'verifying',
      'verified',
      'limited_permissions',
      'rejected',
      'unreachable',
      'indeterminate'
    )
  );

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_credential_revision_check;
ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_credential_revision_check CHECK (
    credential_revision >= 0
    AND (auth_verified_revision IS NULL OR auth_verified_revision >= 0)
  );

ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_value_template_check;
ALTER TABLE public.uconnector_connection
  ADD CONSTRAINT uconnector_connection_auth_value_template_check CHECK (
    auth_value_template IS NULL
    OR (
      length(auth_value_template) BETWEEN 9 AND 200
      AND position('{api_key}' IN auth_value_template) > 0
      AND position(E'\\n' IN auth_value_template) = 0
      AND position(E'\\r' IN auth_value_template) = 0
    )
  );

CREATE INDEX IF NOT EXISTS idx_uconnector_connection_tenant_auth_state
  ON public.uconnector_connection (tenant_id, auth_state, auth_stale_at, updated_at DESC);
`

export const rollbackSql = `
DROP INDEX IF EXISTS public.idx_uconnector_connection_tenant_auth_state;
ALTER TABLE public.uconnector_connection
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_value_template_check,
  DROP CONSTRAINT IF EXISTS uconnector_connection_credential_revision_check,
  DROP CONSTRAINT IF EXISTS uconnector_connection_auth_state_check,
  DROP COLUMN IF EXISTS health_error_json,
  DROP COLUMN IF EXISTS health_probe_json,
  DROP COLUMN IF EXISTS health_checked_at,
  DROP COLUMN IF EXISTS auth_stale_at,
  DROP COLUMN IF EXISTS auth_verified_at,
  DROP COLUMN IF EXISTS auth_verified_config_fingerprint,
  DROP COLUMN IF EXISTS auth_config_fingerprint,
  DROP COLUMN IF EXISTS auth_verified_revision,
  DROP COLUMN IF EXISTS auth_state,
  DROP COLUMN IF EXISTS credential_revision,
  DROP COLUMN IF EXISTS auth_value_template;
`

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
