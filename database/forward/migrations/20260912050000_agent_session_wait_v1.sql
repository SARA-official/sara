-- Detached Evidence Research W1.1 foundation — unit B: generic agent wait/park record (P07).
--
-- WHAT THIS TABLE IS
-- One durable park/resume record per outstanding wait of an agent session. A parked session holds
-- no compute: the loop writes a wait row, yields, and the row is the only thing that remembers how
-- to come back. Heartbeat owns `timer` firing and deadline expiry; resume re-enters through the
-- existing `ai_employee.runtime_reentry` lane.
--
-- WHAT THIS TABLE IS NOT
-- It is not a question store. `agent_session_ask` remains the authoritative store for
-- human-question content (question text, surface, resume payload). For `kind = 'human_question'`
-- the wait row references the ask via `payload_json.ask_id` and duplicates none of its content. No
-- content migration and no change to `agent_session_ask` is part of this work.
--
-- Source: derived from the Kysely `AgentSessionWaitTable` interface in
-- apps/core/src/config/database.ts and the real call sites that already read/write this relation —
-- apps/core/src/ai-employees/canonical/runtime/WaitRequestService.ts (openWait/resolveWait/etc.,
-- including the explicit "That relation exists only in supabase/migrations/DRAFT_*.sql; it is
-- applied in no environment" fence comment), CommandInbox.ts, resultDelivery.ts, and
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_session_wait), which is the code's own
-- authoritative column/type census. Column-for-column identical to the existing engineering draft
-- at supabase/migrations/DRAFT_agent_session_wait.sql (never applied in any environment — see that
-- file's own header); this migration assigns it the real timestamped name and re-derives every
-- column against the Kysely contract rather than trusting the draft on its own.
--
-- REPOSITORY TRAP AVOIDED HERE
-- No CHECK (col IN (...)) constraint on any text column. That predicate is not deparse-stable and
-- has blocked v2 chain calibration before (docs/progress/
-- v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md). `kind`, `status` and `escalation`
-- are therefore plain unconstrained TEXT, matching how agent_session_step.result_status and
-- agent_session.status stay unconstrained. The allowed value sets live in the TypeScript unions in
-- apps/core/src/ai-employees/canonical/runtime/WaitRequestService.ts and are enforced there.
--
-- This migration deliberately does not GRANT the runtime role anything beyond what the required
-- policies below name; see AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES in schemaReadiness.ts, which
-- names exactly `agent_session_wait.sara_app_tenant_isolation`.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.agent_session_wait (
  request_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES public.agent_session(id) ON DELETE CASCADE,

  -- Origin of the wait. run_id/step_id/call_id are nullable because a wait can outlive the run
  -- that opened it, and because heartbeat-originated waits (timer sweeps) have no tool call.
  run_id UUID NULL REFERENCES public.agent_session_run(id) ON DELETE SET NULL,
  step_id UUID NULL REFERENCES public.agent_session_step(id) ON DELETE SET NULL,
  call_id TEXT NULL,

  -- human_question | human_approval | oauth_authorization | timer
  -- | dependency | subprocess | message_reply | external_event | rate_limit
  kind TEXT NOT NULL,

  -- Kind-specific reference payload, never content:
  --   human_question      { ask_id }                       -> agent_session_ask
  --   human_approval      { approval_id }                  -> action_approval
  --   oauth_authorization { provider, integration_account_id }
  --   timer               { reason }                       -- the due time lives in wake_at
  --   dependency          { dependency_task_id, dependency_subtask_id, reason }
  --   subprocess          { subprocess_id, dispatch_id }
  --   message_reply       { conversation_id, message_id }
  --   external_event      { event_type, dedupe_key }
  --   rate_limit          { provider, limit_key }          -- retry time lives in wake_at
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- DELIBERATE SPEC REFINEMENT (spec C2 put the wake time inside payload_json). The heartbeat
  -- timer sweep is a hot, every-tick query over open waits. A jsonb-only wake time forces either a
  -- full scan of open waits or an expression index over a jsonb cast repeated at every call site.
  -- A first-class timestamptz column keeps the sweep a plain b-tree range scan on a partial index,
  -- stays NULL-able so non-scheduled kinds cost nothing, and lets `rate_limit` reuse the same sweep
  -- for its retry-after time. payload_json stays the place for everything not swept on.
  wake_at TIMESTAMPTZ NULL,

  -- Hard stop for the wait, independent of wake_at. Heartbeat marks the row `expired` past this.
  -- NULL means the wait never expires on its own (dependency waits typically).
  deadline_at TIMESTAMPTZ NULL,

  -- none | notify | escalate — per-kind default assigned by WaitRequestService.openWait().
  -- Approvals escalate; timers do not.
  escalation TEXT NOT NULL DEFAULT 'none',

  -- SHA-256 verifier for the opaque, single-use resume capability. The plaintext capability is
  -- returned once by Core when the wait opens and is never persisted, so a table read cannot mint
  -- a valid resume. Single use is enforced by the `status = 'open'` predicate on the resolve
  -- UPDATE; retaining the verifier lets a duplicate resume be answered `already_resolved`.
  resume_token_hash TEXT NOT NULL,

  -- OCC fence against stale resumes: the value of agent_session.session_version at park time.
  -- agent_session.session_version is bumped whenever the session is re-locked for a new run, so a
  -- mismatch at resume time means the session moved on and this continuation is stale.
  expected_session_version INTEGER NOT NULL,

  -- open | resolved | expired | cancelled
  status TEXT NOT NULL DEFAULT 'open',

  -- Terminal detail: resolution input for `resolved`, reason for `cancelled`/`expired`.
  resolution_json JSONB NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ NULL
);

ALTER TABLE public.agent_session_wait OWNER TO sara_migration_admin;

-- Open waits for a session — the loop's "what am I parked on" read, and cancelWaits' target set.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_open_session
  ON public.agent_session_wait (session_id, created_at DESC)
  WHERE status = 'open';

-- Due-wake sweep (timer firing, rate_limit retry). Partial on status, leading on kind so the
-- heartbeat can sweep one kind at a time, ordered by wake_at within it.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_due_wake
  ON public.agent_session_wait (kind, wake_at)
  WHERE status = 'open' AND wake_at IS NOT NULL;

-- Deadline expiry sweep — kind-agnostic, every open wait with a deadline participates.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_due_deadline
  ON public.agent_session_wait (deadline_at)
  WHERE status = 'open' AND deadline_at IS NOT NULL;

-- Resume-token verifier lookup. Unique globally: two rows must never accept the same capability
-- even across tenants. Named to match AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES in
-- schemaReadiness.ts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_session_wait_resume_token_hash
  ON public.agent_session_wait (resume_token_hash);

-- Tenant-scoped operational listing (admin/observability), and the origin lookup from a tool call.
-- Deliberately NOT unique on (run_id, call_id): a retried tool call that re-parks after its first
-- wait was cancelled must be able to open a second row. Dedupe, if wanted, is a wiring-time loop
-- decision, not a schema constraint.
CREATE INDEX IF NOT EXISTS idx_agent_session_wait_tenant_status
  ON public.agent_session_wait (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_session_wait_origin_call
  ON public.agent_session_wait (run_id, call_id)
  WHERE call_id IS NOT NULL;

-- New tenant-bearing table, so promotion brings the complete runtime security boundary with it.
-- FORCE applies the policy even to the non-BYPASSRLS migration owner.
ALTER TABLE public.agent_session_wait ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_wait FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.agent_session_wait;
CREATE POLICY sara_app_tenant_isolation
  ON public.agent_session_wait
  FOR ALL
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Direct browser/database roles must never be able to read the token verifier or wait payload.
-- Core's constrained sara_app role is the only runtime principal with table privileges; RLS still
-- limits it to the active tenant/worker scope.
REVOKE ALL PRIVILEGES ON TABLE public.agent_session_wait
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_session_wait TO sara_app;
