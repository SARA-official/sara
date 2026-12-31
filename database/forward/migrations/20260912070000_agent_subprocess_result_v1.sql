-- Detached Evidence Research W1.1 foundation — unit D: P11 same-employee subprocess terminal
-- result and owner-delivery outbox.
--
-- This migration creates inactive, additive-only storage. Productive delivery stays disabled
-- until the P07 wait, P08 runtime event, and canonical parent re-entry seams land — see
-- AgentSubprocessResultTable's own comment in apps/core/src/config/database.ts ("The corresponding
-- SQL remains an inert draft and no productive delivery lane is registered"). No route,
-- capability, or runtime writer is activated by this migration.
--
-- Source: derived from the Kysely `AgentSubprocessResultTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/coreengine/subprocessPersistencePorts.ts
-- (loadSubprocessTerminalRaceStateInTransaction, persistSubprocessCancellationIfStillAuthorized
-- InTransaction's `insertInto('agent_subprocess_result')`),
-- apps/core/src/ai-employees/canonical/subprocess/resultPersistence.ts and resultDelivery.ts
-- (the P11 outbox writer/reader), and apps/core/src/ai-employees/canonical/sources/research/
-- context.ts (loadResultRow, mapDispatchStatusToTaskStatus — the new detached-research context
-- source this schema gap blocks) — plus apps/core/src/ai-employees/canonical/runtime/
-- schemaReadiness.ts (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_subprocess_result and
-- AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES), which is the code's own authoritative
-- column/type/index census. Column-for-column identical to the existing engineering draft at
-- docs/agent0826/draft-sql/DRAFT_agent_subprocess_result_v1.sql ("INERT DRAFT ONLY. Do not stage,
-- register, calibrate, or apply this file."); this migration assigns it the real timestamped name
-- and re-derives every column against the Kysely contract rather than trusting the draft on its
-- own. subprocessPersistencePorts.ts explicitly documents that this table "carries no cancellation
-- version or idempotency columns of its own" — that state is replayed from the action_log journal
-- instead, which is why no such column appears below.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS agent_subprocess_dispatch_tenant_id_id_uq
  ON public.agent_subprocess_dispatch (tenant_id, id);

CREATE TABLE IF NOT EXISTS public.agent_subprocess_result (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  subprocess_id UUID NOT NULL UNIQUE,
  -- Core's SubprocessTerminalStatus is authoritative. The explicit equality form preserves the
  -- same closed set in SQL without PostgreSQL's non-deparse-stable text-IN scalar-array rewrite
  -- (docs/progress/v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md).
  terminal_status TEXT NOT NULL
    CHECK (
      terminal_status = 'completed'
      OR terminal_status = 'failed'
      OR terminal_status = 'needs_input'
      OR terminal_status = 'budget_exhausted'
      OR terminal_status = 'deadline_exceeded'
      OR terminal_status = 'cancelled'
    ),
  result_json JSONB NOT NULL,
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs_json) = 'array'),
  artifact_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_refs_json) = 'array'),
  created_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(created_refs_json) = 'array'),
  unresolved_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(unresolved_json) = 'array'),
  next_actions_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(next_actions_json) = 'array'),
  schema_valid BOOLEAN NOT NULL,
  -- Core's SubprocessResultOutboxState is authoritative. Deparse-stable scalar equalities; the
  -- structural outbox check below independently rejects unknown states.
  outbox_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (
      outbox_state = 'pending'
      OR outbox_state = 'delivering'
      OR outbox_state = 'delivered'
      OR outbox_state = 'delivery_blocked'
    ),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  lease_owner TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  lease_until TIMESTAMPTZ,
  blocked_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  delivered_at TIMESTAMPTZ,
  CONSTRAINT agent_subprocess_result_dispatch_fk
    FOREIGN KEY (tenant_id, subprocess_id)
    REFERENCES public.agent_subprocess_dispatch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_result_completed_schema_valid_ck
    CHECK (terminal_status <> 'completed' OR schema_valid),
  CONSTRAINT agent_subprocess_result_outbox_shape_ck
    CHECK (
      (
        outbox_state = 'pending'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivering'
        AND length(btrim(lease_owner)) > 0
        AND lease_until IS NOT NULL
        AND delivered_at IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivered'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NOT NULL
        AND blocked_reason IS NULL
      )
      OR (
        outbox_state = 'delivery_blocked'
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND delivered_at IS NULL
        AND length(btrim(blocked_reason)) > 0
      )
    )
);

CREATE INDEX IF NOT EXISTS agent_subprocess_result_pending_delivery_idx
  ON public.agent_subprocess_result (next_attempt_at, created_at, id)
  WHERE outbox_state = 'pending';

CREATE INDEX IF NOT EXISTS agent_subprocess_result_expired_delivery_idx
  ON public.agent_subprocess_result (lease_until, created_at, id)
  WHERE outbox_state = 'delivering';

CREATE INDEX IF NOT EXISTS agent_subprocess_result_blocked_visibility_idx
  ON public.agent_subprocess_result (created_at, id)
  WHERE outbox_state = 'delivery_blocked';

ALTER TABLE public.agent_subprocess_result OWNER TO sara_migration_admin;

ALTER TABLE public.agent_subprocess_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_result FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_subprocess_result FROM PUBLIC, anon, authenticated, sara_app, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_subprocess_result TO sara_app;

CREATE POLICY agent_subprocess_result_tenant_select_v1
  ON public.agent_subprocess_result
  FOR SELECT
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_result_tenant_insert_v1
  ON public.agent_subprocess_result
  FOR INSERT
  TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_result_tenant_update_v1
  ON public.agent_subprocess_result
  FOR UPDATE
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- The terminal payload is immutable once written; only the outbox delivery-mechanics columns may
-- move afterwards (attempt, next_attempt_at, lease_owner, lease_generation, lease_until,
-- blocked_reason, outbox_state, delivered_at). Matches AgentSubprocessResultTable's own comment:
-- "Immutable P11 terminal subprocess result plus its mutable mechanical delivery outbox fields."
CREATE FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.subprocess_id IS DISTINCT FROM OLD.subprocess_id
    OR NEW.terminal_status IS DISTINCT FROM OLD.terminal_status
    OR NEW.result_json IS DISTINCT FROM OLD.result_json
    OR NEW.evidence_refs_json IS DISTINCT FROM OLD.evidence_refs_json
    OR NEW.artifact_refs_json IS DISTINCT FROM OLD.artifact_refs_json
    OR NEW.created_refs_json IS DISTINCT FROM OLD.created_refs_json
    OR NEW.unresolved_json IS DISTINCT FROM OLD.unresolved_json
    OR NEW.next_actions_json IS DISTINCT FROM OLD.next_actions_json
    OR NEW.schema_valid IS DISTINCT FROM OLD.schema_valid
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'agent_subprocess_result terminal payload is immutable';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1() FROM PUBLIC;

CREATE TRIGGER agent_subprocess_result_payload_immutable_v1
  BEFORE UPDATE ON public.agent_subprocess_result
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_agent_subprocess_result_payload_mutation_v1();
