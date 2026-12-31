-- Detached Evidence Research W1.1 foundation — unit E: durable step contract for
-- agent_session_step (spec C1, agent0826 WS2) plus the run lease columns agent_session_run needs
-- to fence recovery/subprocess mutations against it.
--
-- Additive only: every new column is nullable or carries a default, so the existing writer in
-- apps/core/src/ai-employees/canonical/runtime/loop.ts keeps working unchanged until the
-- write-ahead wiring lands. Two backfill UPDATEs correct historical agent_session_step rows to
-- the values the contract would have produced had it existed when they were written; every other
-- statement here is schema-only.
--
-- Source: derived from the Kysely `AgentSessionStepTable` / `AgentSessionRunTable` interfaces in
-- apps/core/src/config/database.ts (the "Durable step contract (spec C1, agent0826 WS2), added by
-- the agent_session_step_durability migration" comment on AgentSessionStepTable, and the lease
-- fields on AgentSessionRunTable) and from the real call sites that already read/write these
-- columns: apps/core/src/coreengine/subprocessPersistencePorts.ts (run.lease_owner,
-- run.lease_generation, run.lease_expires_at; agent_session_step.core_engine_idempotency_key) and
-- apps/core/src/ai-employees/canonical/runtime/schemaReadiness.ts
-- (AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS), which is the code's own authoritative column/type
-- census for both tables. Column-for-column identical to the existing engineering draft at
-- supabase/migrations/DRAFT_agent_session_step_durability.sql (never applied in any environment —
-- see that file's own header), which independently arrived at the same shape; this migration
-- assigns it the real timestamped name and re-derives every column against the Kysely contract
-- rather than trusting the draft on its own.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.agent_session_step
  -- Number of actual re-executions of this logical step, starting at 1. Incremented ONLY when the
  -- tool is really run again; a recovery pass that reconciles a step and then skips it must NOT
  -- increment attempt, otherwise bounded-retry budgets are consumed by crashes that never
  -- re-executed anything.
  ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 1,

  -- Hash of normalized_input_json. Stable across attempts of the same logical step, so recovery
  -- can assert a retry is re-running the same call rather than a different one that happens to
  -- reuse the tool_call_id. NULL for pre-contract rows (see the backfill note below).
  ADD COLUMN IF NOT EXISTS input_hash TEXT NULL,

  -- Lifecycle of the step itself, distinct from result_status (which describes the tool's answer):
  --   running   — written ahead of execution; the outcome is not yet known
  --   completed — execution finished and the outcome was durably recorded
  --   failed    — execution finished with an error that was durably recorded
  --   unknown   — the process died between write-ahead and outcome, or the state cannot be trusted
  -- Intentionally NOT constrained by a CHECK (status IN (...)): such a constraint on a text column
  -- is not deparse-stable in this repository's v2 chain calibration (docs/progress/
  -- v2-calibration-constraint-roundtrip-root-cause-2026-08-12.md). The value set is enforced in
  -- the application layer (StepRecoveryService), consistent with the existing result_status column
  -- on this table, which is also unconstrained. Default 'unknown', not 'completed': a writer that
  -- has not yet been taught the contract produces the conservative value.
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'unknown',

  -- Tool-defined resumable progress. Opaque to the runtime; NULL for tools with no resumable
  -- interior.
  ADD COLUMN IF NOT EXISTS checkpoint_json JSONB NULL,

  -- Execution window. started_at is set at write-ahead time, completed_at when the outcome lands.
  -- A row with started_at set and completed_at NULL is the on-disk signature of a crash.
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL,

  -- Exact durable correlation for the two canonical CoreEngine-routed tools, matched to
  -- action_log.idempotency_key (see subprocessPersistencePorts.ts's write-ahead correlation
  -- update). Recovery must never infer identity from tenant + intent + an approximate time window.
  ADD COLUMN IF NOT EXISTS core_engine_idempotency_key TEXT NULL;

-- Run authority is leased. Every takeover increments lease_generation, and every step/terminal
-- mutation must match both the opaque owner and that generation so a late worker cannot commit.
-- bigint, not integer: node-postgres returns bigint columns as strings by default, and every call
-- site that reads this column (subprocessPersistencePorts.ts, subprocessAuthority.ts) already
-- documents and handles that convention with Number(...).
ALTER TABLE public.agent_session_run
  ADD COLUMN IF NOT EXISTS lease_owner TEXT NULL,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lease_generation BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agent_session_run_recovery_lease
  ON public.agent_session_run (finished_at, lease_expires_at)
  WHERE finished_at IS NULL;

-- Backfill of pre-contract rows.
--
-- Rule (spec C1): existing rows get status='completed' where result_json IS NOT NULL, else
-- 'unknown'.
--
-- MEASURED CAVEAT (carried over from the draft, re-checked against this repository's own
-- migration history): result_json is declared `jsonb NOT NULL DEFAULT '{}'::jsonb` in
-- supabase/migrations/20260404120000_create_agent_runtime_runs_steps.sql and no later migration
-- relaxes it, so `result_json IS NOT NULL` is TRUE for every existing row and this statement marks
-- the entire pre-contract history 'completed'; the 'unknown' branch is unreachable today. That is
-- safe for this table as it stands: every pre-contract row was written post-hoc, after its tool
-- call had already returned, so 'completed' is in fact correct for all of them, and the rule
-- reaches the right answer even though it does so vacuously. Implemented literally, as specified.
UPDATE public.agent_session_step
SET status = CASE WHEN result_json IS NOT NULL THEN 'completed' ELSE 'unknown' END
WHERE status = 'unknown';

-- Alternative, non-vacuous reading — NOT applied here, kept only as a documented alternative for
-- whoever integrates this migration to choose between. Distinguishes rows that carry an actual
-- tool result from rows whose result was never recorded:
--   UPDATE agent_session_step
--   SET status = CASE
--     WHEN result_json IS NOT NULL AND result_json <> '{}'::jsonb THEN 'completed'
--     ELSE 'unknown'
--   END
--   WHERE status = 'unknown';

-- Execution window for backfilled rows. created_at is the moment the post-hoc row was appended,
-- i.e. the completion instant; latency_ms is the measured duration of the call, so the start
-- instant is recoverable exactly rather than guessed.
UPDATE public.agent_session_step
SET
  completed_at = created_at,
  started_at = created_at - make_interval(secs => latency_ms / 1000.0)
WHERE completed_at IS NULL;

-- input_hash is deliberately left NULL for pre-contract rows: the hash is defined over the
-- application's canonical normalization of normalized_input_json, which PostgreSQL's jsonb text
-- rendering does not reproduce byte-for-byte. Recovery treats a NULL input_hash as "identity
-- unverifiable" and falls back to (run_id, tool_call_id), which is already uniquely indexed.

-- Recovery scan path: find the unfinished steps of a run without scanning the run's whole history.
CREATE INDEX IF NOT EXISTS idx_agent_session_step_run_status
  ON public.agent_session_step (run_id, status)
  WHERE status IN ('running', 'unknown');

COMMENT ON COLUMN public.agent_session_step.attempt IS
  'Actual re-execution count for this logical step, starting at 1. Not incremented by a reconcile-then-skip recovery.';
COMMENT ON COLUMN public.agent_session_step.input_hash IS
  'Hash of the canonically normalized tool input. Stable across attempts; NULL for pre-contract rows.';
COMMENT ON COLUMN public.agent_session_step.status IS
  'Step lifecycle: running | completed | failed | unknown. Distinct from result_status, which describes the tool outcome.';
COMMENT ON COLUMN public.agent_session_step.checkpoint_json IS
  'Tool-defined resumable progress. Opaque to the runtime.';
COMMENT ON COLUMN public.agent_session_step.started_at IS
  'Set when the step row is written ahead of execution.';
COMMENT ON COLUMN public.agent_session_step.completed_at IS
  'Set when the outcome is durably recorded. NULL with started_at set is the crash signature.';
COMMENT ON COLUMN public.agent_session_step.core_engine_idempotency_key IS
  'Exact CoreEngine action_log idempotency correlation, computed by the canonical executor helper.';
COMMENT ON COLUMN public.agent_session_run.lease_owner IS
  'Opaque owner of the active run lease. Mutations also fence on lease_generation.';
COMMENT ON COLUMN public.agent_session_run.lease_expires_at IS
  'Run lease deadline; recovery may claim only unfinished runs whose lease is expired.';
COMMENT ON COLUMN public.agent_session_run.lease_generation IS
  'Monotonic fencing token incremented on every recovery claim.';
