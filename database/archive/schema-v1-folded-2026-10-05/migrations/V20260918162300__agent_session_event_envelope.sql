-- Durable runtime event envelope on agent_session_event (E08 phase A, formerly P08 spec C4).
-- Promoted from supabase/migrations/DRAFT_agent_session_event_envelope.sql — see that file's
-- history for the P08 discussion; it is removed in this same change so only one copy exists.
--
-- Strictly additive. Every column is nullable and no existing column, index, constraint or default
-- is altered or dropped, so the dual-write era — during which legacy writers keep inserting rows
-- with no envelope fields — continues to work untouched.
--
-- Mapping to the envelope type in
-- apps/core/src/ai-employees/canonical/runtime/runtimeEvents.ts:
--
--   envelope.event_id     -> event_id      (new)
--   envelope.tenant_id    -> tenant_id     (exists)
--   envelope.session_id   -> session_id    (exists)
--   envelope.run_id       -> run_id        (exists)
--   envelope.step_id      -> step_id       (new)
--   envelope.sequence     -> sequence      (new)
--   envelope.expected_next_within_ms -> expected_next_within_ms (new, Core-derived)
--   envelope.type         -> event_type    (exists — reused, not duplicated)
--   envelope.occurred_at  -> occurred_at   (new; created_at stays as the insert-time stamp)
--   envelope.payload_json -> event_payload (exists — reused, not duplicated)
--
-- Deliberately NO check constraint on event_type. A `CHECK (col IN (...))` on a varchar/text column
-- is not deparse-stable and has broken schema-restore proofs in this repository before. The closed
-- union is enforced in TypeScript (RUNTIME_EVENT_TYPES) and at the emitter boundary
-- (assertEmittableRuntimeEventType), which is where a violation can produce a useful error anyway.

ALTER TABLE public.agent_session_event
  ADD COLUMN IF NOT EXISTS event_id uuid,
  ADD COLUMN IF NOT EXISTS sequence bigint,
  ADD COLUMN IF NOT EXISTS step_id uuid,
  ADD COLUMN IF NOT EXISTS expected_next_within_ms integer,
  ADD COLUMN IF NOT EXISTS occurred_at timestamptz;

COMMENT ON COLUMN public.agent_session_event.event_id IS
  'Dedup key for at-least-once delivery. Stable across redelivery of the same logical event.';
COMMENT ON COLUMN public.agent_session_event.sequence IS
  'Strictly monotonic per session, never reused. Allocated under a FOR UPDATE lock of the parent agent_session row. Null on rows written before the envelope existed.';
COMMENT ON COLUMN public.agent_session_event.step_id IS
  'Owning step, when the event belongs to one. Null for session-level and run-level events.';
COMMENT ON COLUMN public.agent_session_event.occurred_at IS
  'When the event happened, as opposed to created_at which is when the row was written.';
COMMENT ON COLUMN public.agent_session_event.expected_next_within_ms IS
  'Core-owned liveness hint derived from durable session scheduling, open wait wake/deadline state, and Core heartbeat configuration. Null means no scheduled next event is known.';

-- Ordering guarantee. Partial, because dual-write era rows predate `sequence` and legacy writers
-- keep producing null-sequence rows until the emit sites are converted; a non-partial unique index
-- would be satisfied by those nulls today but would block the moment two legacy rows coexist under
-- a stricter definition. Making the predicate explicit says the guarantee applies to enveloped rows
-- only, which is exactly what the reconnect read relies on.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_session_event_session_sequence
  ON public.agent_session_event (session_id, sequence)
  WHERE sequence IS NOT NULL;

-- Dedup guarantee. The emitter inserts with ON CONFLICT DO NOTHING against this index, so a retried
-- delivery of the same event_id is a no-op rather than a duplicate row.
--
-- Deliberately NOT partial, unlike the sequence index above. Postgres infers the arbiter index for
-- ON CONFLICT from the conflict target, and it will only consider a *partial* index when the
-- statement repeats that index's predicate — otherwise it fails with 42P10, "there is no unique or
-- exclusion constraint matching the ON CONFLICT specification". A `where event_id is not null`
-- predicate here would therefore have forced every emit site to restate the predicate to get dedup.
-- It buys nothing anyway: a unique index already treats NULLs as distinct, so the dual-write era
-- rows, which all carry event_id null, coexist happily under a plain unique index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_session_event_event_id
  ON public.agent_session_event (event_id);

-- Replay read path: "events for this session since sequence N, ordered". The unique index above is
-- (session_id, sequence) and already serves it, but the reconnect route is tenant-scoped, and
-- leading with tenant_id keeps the scan inside one tenant.
CREATE INDEX IF NOT EXISTS idx_agent_session_event_tenant_session_sequence
  ON public.agent_session_event (tenant_id, session_id, sequence)
  WHERE sequence IS NOT NULL;
