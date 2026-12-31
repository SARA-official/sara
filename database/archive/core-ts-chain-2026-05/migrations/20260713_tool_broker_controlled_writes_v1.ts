/**
 * Migration: Tool Broker controlled writes v1
 *
 * Adds expiring semantic proposals, immutable execution commands, and a
 * one-to-one CoreEngine execution audit. No route or rollout flag is enabled by
 * this migration.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_uconnector_connection_tenant_id_id
  ON public.uconnector_connection (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_action_log_tenant_id_id
  ON public.action_log (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hats_tenant_id_id
  ON public.hats (tenant_id, id);

CREATE TABLE IF NOT EXISTS public.tool_broker_write_proposal (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  created_by_type TEXT NOT NULL,
  created_by_id UUID NOT NULL,
  origin_json JSONB NOT NULL,
  origin_hash TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  capability_graph_snapshot_id UUID NOT NULL,
  capability_graph_hash TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  connection_id UUID NOT NULL,
  resource_key TEXT NOT NULL,
  action_key TEXT NOT NULL,
  risk_class TEXT NOT NULL,
  confirmation_policy_json JSONB NOT NULL,
  policy_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation',
  idempotency_key TEXT NOT NULL,
  proposal_hash TEXT NOT NULL,
  parameters_hash TEXT NOT NULL,
  preconditions_hash TEXT NOT NULL,
  preview_hash TEXT NOT NULL,
  mechanics_hash TEXT NOT NULL,
  parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  preconditions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  preview_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  mechanics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  terminal_result_json JSONB NULL,
  terminal_error_json JSONB NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  confirmed_by_type TEXT NULL,
  confirmed_by_id UUID NULL,
  confirmed_at TIMESTAMPTZ NULL,
  cancelled_by_type TEXT NULL,
  cancelled_by_id UUID NULL,
  cancelled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_write_proposal_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_write_proposal_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_write_proposal_snapshot_fkey
    FOREIGN KEY (tenant_id, capability_graph_snapshot_id)
    REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_write_proposal_actor_check CHECK (
    created_by_type IN ('human', 'agent', 'system')
    AND (confirmed_by_type IS NULL OR confirmed_by_type = 'human')
    AND (cancelled_by_type IS NULL OR cancelled_by_type IN ('human', 'agent', 'system'))
  ),
  CONSTRAINT tool_broker_write_proposal_risk_check CHECK (
    risk_class IN ('mutation', 'destructive', 'external')
  ),
  CONSTRAINT tool_broker_write_proposal_status_check CHECK (
    status IN (
      'awaiting_confirmation', 'confirmed', 'executing', 'succeeded', 'failed',
      'ambiguous', 'cancelled', 'expired', 'stale'
    )
  ),
  CONSTRAINT tool_broker_write_proposal_expiry_check CHECK (
    expires_at >= created_at + INTERVAL '1 minute'
    AND expires_at <= created_at + INTERVAL '1 hour'
  ),
  CONSTRAINT tool_broker_write_proposal_confirmation_check CHECK (
    (
      (confirmed_by_type IS NULL AND confirmed_by_id IS NULL AND confirmed_at IS NULL)
      OR (confirmed_by_type = 'human' AND confirmed_by_id IS NOT NULL AND confirmed_at IS NOT NULL)
    )
    AND (
      status <> 'awaiting_confirmation'
      OR (confirmed_by_type IS NULL AND confirmed_by_id IS NULL AND confirmed_at IS NULL)
    )
    AND (
      status NOT IN ('confirmed', 'executing', 'succeeded', 'failed', 'ambiguous', 'stale')
      OR (confirmed_by_type = 'human' AND confirmed_by_id IS NOT NULL AND confirmed_at IS NOT NULL)
    )
  ),
  CONSTRAINT tool_broker_write_proposal_cancellation_check CHECK (
    (cancelled_by_type IS NULL AND cancelled_by_id IS NULL AND cancelled_at IS NULL)
    OR (cancelled_by_type IS NOT NULL AND cancelled_by_id IS NOT NULL AND cancelled_at IS NOT NULL)
  ),
  CONSTRAINT tool_broker_write_proposal_json_check CHECK (
    jsonb_typeof(confirmation_policy_json) = 'object'
    AND (confirmation_policy_json->>'hash') IS NOT DISTINCT FROM policy_hash
    AND (confirmation_policy_json->>'gate') IS NOT DISTINCT FROM 'proposal_required'
    AND (confirmation_policy_json->>'explicit_human_confirmation_required')
      IS NOT DISTINCT FROM 'true'
    AND jsonb_typeof(origin_json) = 'object'
    AND jsonb_typeof(parameters_json) = 'object'
    AND jsonb_typeof(preconditions_json) = 'object'
    AND jsonb_typeof(preview_json) = 'object'
    AND jsonb_typeof(mechanics_json) = 'object'
    AND (terminal_result_json IS NULL OR jsonb_typeof(terminal_result_json) = 'object')
    AND (terminal_error_json IS NULL OR jsonb_typeof(terminal_error_json) = 'object')
  ),
  CONSTRAINT tool_broker_write_proposal_budget_check CHECK (
    octet_length(origin_json::text) <= 32768
    AND octet_length(parameters_json::text) <= 32768
    AND octet_length(preconditions_json::text) <= 16384
    AND octet_length(preview_json::text) <= 24576
    AND octet_length(mechanics_json::text) <= 32768
    AND (terminal_result_json IS NULL OR octet_length(terminal_result_json::text) <= 65536)
    AND (terminal_error_json IS NULL OR octet_length(terminal_error_json::text) <= 16384)
  ),
  CONSTRAINT tool_broker_write_proposal_hash_check CHECK (
    capability_graph_hash ~ '^[a-f0-9]{64}$'
    AND policy_hash ~ '^[a-f0-9]{64}$'
    AND proposal_hash ~ '^[a-f0-9]{64}$'
    AND parameters_hash ~ '^[a-f0-9]{64}$'
    AND preconditions_hash ~ '^[a-f0-9]{64}$'
    AND preview_hash ~ '^[a-f0-9]{64}$'
    AND mechanics_hash ~ '^[a-f0-9]{64}$'
    AND origin_hash ~ '^[a-f0-9]{64}$'
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_write_command (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  proposal_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed',
  idempotency_key TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  action_log_id UUID NULL,
  trace_id UUID NULL,
  result_json JSONB NULL,
  error_json JSONB NULL,
  provider_request_started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_write_command_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_write_command_proposal_unique UNIQUE (tenant_id, proposal_id),
  CONSTRAINT tool_broker_write_command_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT tool_broker_write_command_action_log_unique UNIQUE (action_log_id),
  CONSTRAINT tool_broker_write_command_proposal_fkey
    FOREIGN KEY (tenant_id, proposal_id)
    REFERENCES public.tool_broker_write_proposal (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_write_command_status_check CHECK (
    status IN ('confirmed', 'executing', 'succeeded', 'failed', 'ambiguous', 'cancelled', 'expired', 'stale')
  ),
  CONSTRAINT tool_broker_write_command_hash_check CHECK (command_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT tool_broker_write_command_json_check CHECK (
    (result_json IS NULL OR jsonb_typeof(result_json) = 'object')
    AND (error_json IS NULL OR jsonb_typeof(error_json) = 'object')
  ),
  CONSTRAINT tool_broker_write_command_budget_check CHECK (
    (result_json IS NULL OR octet_length(result_json::text) <= 65536)
    AND (error_json IS NULL OR octet_length(error_json::text) <= 16384)
  ),
  CONSTRAINT tool_broker_write_command_claim_check CHECK (
    (status = 'confirmed' AND action_log_id IS NULL AND trace_id IS NULL AND provider_request_started_at IS NULL)
    OR (status <> 'confirmed' AND (
      status IN ('cancelled', 'expired', 'stale')
      OR (action_log_id IS NOT NULL AND trace_id IS NOT NULL AND provider_request_started_at IS NOT NULL)
    ))
  )
);

CREATE TABLE IF NOT EXISTS public.tool_broker_write_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  proposal_id UUID NOT NULL,
  command_id UUID NOT NULL,
  action_log_id UUID NOT NULL,
  trace_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'executing',
  execution_actor_type TEXT NOT NULL,
  execution_actor_id UUID NOT NULL,
  hat_id UUID NOT NULL,
  provider_key TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  action_key TEXT NOT NULL,
  proposal_hash TEXT NOT NULL,
  command_hash TEXT NOT NULL,
  external_ref TEXT NULL,
  result_hash TEXT NULL,
  error_code TEXT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_write_audit_command_unique UNIQUE (tenant_id, command_id),
  CONSTRAINT tool_broker_write_audit_action_log_unique UNIQUE (action_log_id),
  CONSTRAINT tool_broker_write_audit_proposal_fkey
    FOREIGN KEY (tenant_id, proposal_id)
    REFERENCES public.tool_broker_write_proposal (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT tool_broker_write_audit_status_check CHECK (
    status IN ('executing', 'succeeded', 'failed', 'ambiguous')
  ),
  CONSTRAINT tool_broker_write_audit_actor_check CHECK (
    execution_actor_type IN ('human', 'agent', 'system')
  ),
  CONSTRAINT tool_broker_write_audit_hash_check CHECK (
    proposal_hash ~ '^[a-f0-9]{64}$'
    AND command_hash ~ '^[a-f0-9]{64}$'
    AND (result_hash IS NULL OR result_hash ~ '^[a-f0-9]{64}$')
  )
);

ALTER TABLE public.tool_broker_write_proposal
  DROP CONSTRAINT IF EXISTS tool_broker_write_proposal_connection_id_fkey;
ALTER TABLE public.tool_broker_write_proposal
  DROP CONSTRAINT IF EXISTS tool_broker_write_proposal_connection_tenant_fkey;
ALTER TABLE public.tool_broker_write_proposal
  ADD CONSTRAINT tool_broker_write_proposal_connection_tenant_fkey
  FOREIGN KEY (tenant_id, connection_id)
  REFERENCES public.uconnector_connection (tenant_id, id)
  ON DELETE RESTRICT;

ALTER TABLE public.tool_broker_write_command
  DROP CONSTRAINT IF EXISTS tool_broker_write_command_action_log_id_fkey;
ALTER TABLE public.tool_broker_write_command
  DROP CONSTRAINT IF EXISTS tool_broker_write_command_action_log_tenant_fkey;
ALTER TABLE public.tool_broker_write_command
  ADD CONSTRAINT tool_broker_write_command_action_log_tenant_fkey
  FOREIGN KEY (tenant_id, action_log_id)
  REFERENCES public.action_log (tenant_id, id)
  ON DELETE RESTRICT;

ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_command_fkey;
ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_command_proposal_fkey;
ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_command_action_log_fkey;

ALTER TABLE public.tool_broker_write_command
  DROP CONSTRAINT IF EXISTS tool_broker_write_command_audit_proposal_link_unique;
ALTER TABLE public.tool_broker_write_command
  ADD CONSTRAINT tool_broker_write_command_audit_proposal_link_unique
  UNIQUE (tenant_id, id, proposal_id);
ALTER TABLE public.tool_broker_write_command
  DROP CONSTRAINT IF EXISTS tool_broker_write_command_audit_action_link_unique;
ALTER TABLE public.tool_broker_write_command
  ADD CONSTRAINT tool_broker_write_command_audit_action_link_unique
  UNIQUE (tenant_id, id, action_log_id);

ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_action_log_id_fkey;
ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_action_log_tenant_fkey;
ALTER TABLE public.tool_broker_write_audit
  ADD CONSTRAINT tool_broker_write_audit_action_log_tenant_fkey
  FOREIGN KEY (tenant_id, action_log_id)
  REFERENCES public.action_log (tenant_id, id)
  ON DELETE RESTRICT;

ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_hat_id_fkey;
ALTER TABLE public.tool_broker_write_audit
  DROP CONSTRAINT IF EXISTS tool_broker_write_audit_hat_tenant_fkey;
ALTER TABLE public.tool_broker_write_audit
  ADD CONSTRAINT tool_broker_write_audit_hat_tenant_fkey
  FOREIGN KEY (tenant_id, hat_id)
  REFERENCES public.hats (tenant_id, id)
  ON DELETE RESTRICT;

ALTER TABLE public.tool_broker_write_audit
  ADD CONSTRAINT tool_broker_write_audit_command_proposal_fkey
  FOREIGN KEY (tenant_id, command_id, proposal_id)
  REFERENCES public.tool_broker_write_command (tenant_id, id, proposal_id)
  ON DELETE RESTRICT;
ALTER TABLE public.tool_broker_write_audit
  ADD CONSTRAINT tool_broker_write_audit_command_action_log_fkey
  FOREIGN KEY (tenant_id, command_id, action_log_id)
  REFERENCES public.tool_broker_write_command (tenant_id, id, action_log_id)
  ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_tool_broker_write_proposal_expiry
  ON public.tool_broker_write_proposal (tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_tool_broker_write_proposal_target
  ON public.tool_broker_write_proposal (tenant_id, connection_id, resource_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_write_command_status
  ON public.tool_broker_write_command (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_write_audit_trace
  ON public.tool_broker_write_audit (tenant_id, trace_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.tool_broker_write_proposal_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.tenant_id, NEW.created_by_type, NEW.created_by_id, NEW.origin_json, NEW.origin_hash,
    NEW.capability_id, NEW.capability_version, NEW.capability_graph_snapshot_id,
    NEW.capability_graph_hash, NEW.provider_key, NEW.connection_id,
    NEW.resource_key, NEW.action_key, NEW.risk_class,
    NEW.confirmation_policy_json, NEW.policy_hash, NEW.idempotency_key,
    NEW.proposal_hash, NEW.parameters_hash, NEW.preconditions_hash,
    NEW.preview_hash, NEW.mechanics_hash, NEW.parameters_json,
    NEW.preconditions_json, NEW.preview_json, NEW.mechanics_json,
    NEW.expires_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.created_by_type, OLD.created_by_id, OLD.origin_json, OLD.origin_hash,
    OLD.capability_id, OLD.capability_version, OLD.capability_graph_snapshot_id,
    OLD.capability_graph_hash, OLD.provider_key, OLD.connection_id,
    OLD.resource_key, OLD.action_key, OLD.risk_class,
    OLD.confirmation_policy_json, OLD.policy_hash, OLD.idempotency_key,
    OLD.proposal_hash, OLD.parameters_hash, OLD.preconditions_hash,
    OLD.preview_hash, OLD.mechanics_hash, OLD.parameters_json,
    OLD.preconditions_json, OLD.preview_json, OLD.mechanics_json,
    OLD.expires_at, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'tool_broker_write_proposal immutable fields cannot change';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'awaiting_confirmation' AND NEW.status IN ('confirmed', 'cancelled', 'expired'))
    OR (OLD.status = 'confirmed' AND NEW.status IN ('executing', 'cancelled', 'expired', 'stale'))
    OR (OLD.status = 'executing' AND NEW.status IN ('succeeded', 'failed', 'ambiguous'))
  ) THEN
    RAISE EXCEPTION 'invalid tool_broker_write_proposal status transition: % -> %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.tool_broker_write_command_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.tenant_id, NEW.proposal_id, NEW.idempotency_key,
    NEW.command_hash, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.proposal_id, OLD.idempotency_key,
    OLD.command_hash, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'tool_broker_write_command immutable fields cannot change';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'confirmed' AND NEW.status IN ('executing', 'cancelled', 'expired', 'stale'))
    OR (OLD.status = 'executing' AND NEW.status IN ('succeeded', 'failed', 'ambiguous'))
  ) THEN
    RAISE EXCEPTION 'invalid tool_broker_write_command status transition: % -> %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.tool_broker_write_audit_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.tenant_id, NEW.proposal_id, NEW.command_id, NEW.action_log_id,
    NEW.trace_id, NEW.execution_actor_type, NEW.execution_actor_id,
    NEW.hat_id, NEW.provider_key, NEW.resource_key, NEW.action_key,
    NEW.proposal_hash, NEW.command_hash, NEW.started_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.proposal_id, OLD.command_id, OLD.action_log_id,
    OLD.trace_id, OLD.execution_actor_type, OLD.execution_actor_id,
    OLD.hat_id, OLD.provider_key, OLD.resource_key, OLD.action_key,
    OLD.proposal_hash, OLD.command_hash, OLD.started_at, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'tool_broker_write_audit immutable linkage cannot change';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    OLD.status = 'executing' AND NEW.status IN ('succeeded', 'failed', 'ambiguous')
  ) THEN
    RAISE EXCEPTION 'invalid tool_broker_write_audit status transition: % -> %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_broker_write_proposal_guard_trigger ON public.tool_broker_write_proposal;
CREATE TRIGGER tool_broker_write_proposal_guard_trigger
BEFORE UPDATE ON public.tool_broker_write_proposal
FOR EACH ROW EXECUTE FUNCTION public.tool_broker_write_proposal_guard();

DROP TRIGGER IF EXISTS tool_broker_write_command_guard_trigger ON public.tool_broker_write_command;
CREATE TRIGGER tool_broker_write_command_guard_trigger
BEFORE UPDATE ON public.tool_broker_write_command
FOR EACH ROW EXECUTE FUNCTION public.tool_broker_write_command_guard();

DROP TRIGGER IF EXISTS tool_broker_write_audit_guard_trigger ON public.tool_broker_write_audit;
CREATE TRIGGER tool_broker_write_audit_guard_trigger
BEFORE UPDATE ON public.tool_broker_write_audit
FOR EACH ROW EXECUTE FUNCTION public.tool_broker_write_audit_guard();

ALTER TABLE public.tool_broker_write_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_write_proposal FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_write_command ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_write_command FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_write_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_write_audit FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tool_broker_write_proposal FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_write_command FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.tool_broker_write_audit FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE ON public.tool_broker_write_proposal TO sara_app;
GRANT SELECT, INSERT, UPDATE ON public.tool_broker_write_command TO sara_app;
GRANT SELECT, INSERT, UPDATE ON public.tool_broker_write_audit TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_proposal;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_write_proposal
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_command;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_write_command
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_audit;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_write_audit
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_audit;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_command;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_write_proposal;
REVOKE ALL ON TABLE public.tool_broker_write_audit FROM sara_app;
REVOKE ALL ON TABLE public.tool_broker_write_command FROM sara_app;
REVOKE ALL ON TABLE public.tool_broker_write_proposal FROM sara_app;
DROP TRIGGER IF EXISTS tool_broker_write_audit_guard_trigger ON public.tool_broker_write_audit;
DROP TRIGGER IF EXISTS tool_broker_write_command_guard_trigger ON public.tool_broker_write_command;
DROP TRIGGER IF EXISTS tool_broker_write_proposal_guard_trigger ON public.tool_broker_write_proposal;
DROP FUNCTION IF EXISTS public.tool_broker_write_audit_guard();
DROP FUNCTION IF EXISTS public.tool_broker_write_command_guard();
DROP FUNCTION IF EXISTS public.tool_broker_write_proposal_guard();
DROP INDEX IF EXISTS public.idx_tool_broker_write_audit_trace;
DROP INDEX IF EXISTS public.idx_tool_broker_write_command_status;
DROP INDEX IF EXISTS public.idx_tool_broker_write_proposal_target;
DROP INDEX IF EXISTS public.idx_tool_broker_write_proposal_expiry;
DROP TABLE IF EXISTS public.tool_broker_write_audit;
DROP TABLE IF EXISTS public.tool_broker_write_command;
DROP TABLE IF EXISTS public.tool_broker_write_proposal;
DROP INDEX IF EXISTS public.uq_hats_tenant_id_id;
DROP INDEX IF EXISTS public.uq_action_log_tenant_id_id;
DROP INDEX IF EXISTS public.uq_uconnector_connection_tenant_id_id;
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
