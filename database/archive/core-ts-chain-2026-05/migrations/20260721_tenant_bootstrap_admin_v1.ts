import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS tenant_name_normalized_unique
  ON public.tenant (lower(btrim(name)));

CREATE TABLE IF NOT EXISTS public.tenant_bootstrap_operation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key UUID NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES public.tenant(id) ON DELETE RESTRICT,
  tenant_name TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  owner_role TEXT NOT NULL DEFAULT 'admin',
  status TEXT NOT NULL DEFAULT 'running',
  current_step TEXT NOT NULL DEFAULT 'tenant',
  steps_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT NULL,
  error_message TEXT NULL,
  invitation_id UUID NULL REFERENCES public.tenant_invitations(id) ON DELETE RESTRICT,
  invitation_token_ciphertext TEXT NULL,
  invitation_claimed_at TIMESTAMPTZ NULL,
  invitation_claimed_by UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  invitation_expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  CONSTRAINT tenant_bootstrap_operation_request_hash_check
    CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tenant_bootstrap_operation_reason_check
    CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  CONSTRAINT tenant_bootstrap_operation_email_lower_check
    CHECK (owner_email = lower(owner_email)),
  CONSTRAINT tenant_bootstrap_operation_owner_role_check
    CHECK (owner_role = 'admin'),
  CONSTRAINT tenant_bootstrap_operation_status_check
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  CONSTRAINT tenant_bootstrap_operation_step_check
    CHECK (current_step IN (
      'tenant', 'policy', 'search_defaults', 'standard_team',
      'runtime_profiles', 'prepared_metadata', 'invitation_activation', 'complete'
    )),
  CONSTRAINT tenant_bootstrap_operation_steps_shape_check
    CHECK (jsonb_typeof(steps_json) = 'object'),
  CONSTRAINT tenant_bootstrap_operation_invitation_claim_check CHECK (
    (invitation_claimed_at IS NULL AND invitation_claimed_by IS NULL)
    OR (invitation_claimed_at IS NOT NULL AND invitation_claimed_by IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS tenant_bootstrap_operation_created_idx
  ON public.tenant_bootstrap_operation (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tenant_bootstrap_operation_tenant_idx
  ON public.tenant_bootstrap_operation (tenant_id, created_at DESC)
  WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tenant_bootstrap_operation_recovery_idx
  ON public.tenant_bootstrap_operation (status, updated_at DESC)
  WHERE status IN ('partial', 'failed');

CREATE TABLE IF NOT EXISTS public.tenant_bootstrap_operation_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES public.tenant_bootstrap_operation(id) ON DELETE RESTRICT,
  actor_user_id UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  step_key TEXT NULL,
  status TEXT NOT NULL,
  reason TEXT NULL,
  request_id TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tenant_bootstrap_operation_event_detail_shape_check
    CHECK (jsonb_typeof(detail) = 'object')
);

CREATE INDEX IF NOT EXISTS tenant_bootstrap_operation_event_operation_idx
  ON public.tenant_bootstrap_operation_event (operation_id, created_at ASC, id ASC);

ALTER TABLE public.tenant_bootstrap_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_bootstrap_operation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_bootstrap_operation_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_bootstrap_operation_event FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tenant_bootstrap_operation FROM PUBLIC;
REVOKE ALL ON TABLE public.tenant_bootstrap_operation_event FROM PUBLIC;
-- Existing environments grant broad table privileges to sara_app through
-- ALTER DEFAULT PRIVILEGES. Reset those inherited-at-creation ACLs before
-- installing the deliberately narrow runtime contract below.
REVOKE ALL ON TABLE public.tenant_bootstrap_operation FROM sara_app;
REVOKE ALL ON TABLE public.tenant_bootstrap_operation_event FROM sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tenant_bootstrap_operation TO sara_app;
GRANT SELECT, INSERT ON TABLE public.tenant_bootstrap_operation_event TO sara_app;

DROP POLICY IF EXISTS tenant_bootstrap_operation_platform_admin ON public.tenant_bootstrap_operation;
CREATE POLICY tenant_bootstrap_operation_platform_admin
  ON public.tenant_bootstrap_operation FOR ALL TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

DROP POLICY IF EXISTS tenant_bootstrap_operation_event_platform_admin
  ON public.tenant_bootstrap_operation_event;
CREATE POLICY tenant_bootstrap_operation_event_platform_admin
  ON public.tenant_bootstrap_operation_event FOR ALL TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

COMMENT ON TABLE public.tenant_bootstrap_operation IS
  'Durable, platform-admin-only tenant bootstrap state. Invitation material is encrypted and claim-once.';
COMMENT ON TABLE public.tenant_bootstrap_operation_event IS
  'Append-only evidence for platform tenant bootstrap transitions.';
`

export const rollbackSql = `
-- Production rollback is deliberately non-destructive. Disable the application routes first.
-- Retain operation and event evidence, tenant rows, invitations, and the normalized-name fence.
SELECT 1;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(migrationSql).execute(transaction)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(rollbackSql).execute(transaction)
  })
}
