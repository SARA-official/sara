-- ACT-10 P16 employee mailbox send path: first real Schema V1 migration for
-- `team_message_send`. Two additive tables only, no change to any existing row.
--
-- Scope is deliberately the send path alone (CoreEngineMailboxAuthority.execute /
-- apps/core/src/coreengine/mailboxAuthority.ts and apps/core/src/coordination/mailbox/):
-- one message per A->B (or reply) send, and one reply-wait row per message that
-- `expects_reply`. No delivery-lease/backoff columns are added here — nothing in
-- `MailboxMessageRepositoryPort` (apps/core/src/coordination/mailbox/ports.ts) mutates
-- delivery state yet; that is the separate postcommit-consumer step named in the design
-- plan (docs stream: E10-mailbox-delegation-first-step.md section 3) and is intentionally
-- out of scope here.
--
-- Column-for-column derived from `MailboxMessageRecord`
-- (apps/core/src/coordination/mailbox/contracts.ts) and `MailboxReplyWaitRepositoryPort`
-- (apps/core/src/coordination/mailbox/ports.ts). Shaped after the deferred design
-- artifact at docs/agent0826/draft-sql/DRAFT_agent_employee_mailbox.sql (never applied,
-- and left untouched — it is a separate, already-tested documentation artifact), but
-- following this chain's live conventions instead of that artifact's: plain
-- `CHECK (col IN (...))` predicates (the deparse-stability trap the draft avoided belongs
-- to the retired `database/forward` v2 calibration chain, not Schema V1 — see
-- database/migrations/V20260918040000__outbound_drafts_foundation.sql for the same
-- pattern already live here), `public.app_can_access_tenant(tenant_id)` RLS (the
-- exclusive convention in every migration in this directory; `app_current_tenant_id` is
-- a schema-v1 baseline function used only by inert drafts), and one unified
-- `sara_app_tenant_isolation` FOR ALL policy per table. `public.agent (tenant_id, id)`
-- and `public.action_log (tenant_id, id)` already carry unique indexes in the applied
-- baseline (`agent_tenant_id_id_uq`, `uq_action_log_tenant_id_id`), so this migration
-- does not recreate them.

CREATE TABLE public.agent_coordination_message (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  sender_employee_id uuid NOT NULL,
  recipient_employee_id uuid NOT NULL,
  -- The resolved recipient session this send notified (CoreEngineMailboxRecipientSession).
  -- Carried on the row so a replayed idempotent send (`loadPersistedSend`) can reconstruct its
  -- exact prior action without re-deriving session resolution from current, possibly different,
  -- state. Nullable because `MailboxMessageRecord` (the generic `MailboxMessageRepositoryPort
  -- .insert` shape) carries no session reference at all — only the CoreEngine send transaction's
  -- own `persistSend` write (apps/core/src/coreengine/mailboxPersistencePorts.ts) populates it.
  recipient_session_id uuid NULL,
  conversation_id uuid NOT NULL,
  reply_to_message_id uuid NULL,
  related_object_type text NULL,
  related_object_id uuid NULL,
  kind text NOT NULL CHECK (
    kind IN ('inform', 'question', 'blocker', 'review_request', 'handoff', 'reply')
  ),
  subject text NULL CHECK (subject IS NULL OR length(btrim(subject)) BETWEEN 1 AND 240),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 16000),
  expects_reply boolean NOT NULL DEFAULT false,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  evidence_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs_json) = 'array' AND jsonb_array_length(evidence_refs_json) <= 50),
  artifact_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_refs_json) = 'array' AND jsonb_array_length(artifact_refs_json) <= 50),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  idempotency_fingerprint text NOT NULL CHECK (length(idempotency_fingerprint) = 64),
  sender_team_config_id uuid NOT NULL,
  sender_team_config_version integer NOT NULL CHECK (sender_team_config_version > 0),
  sender_team_config_hash text NOT NULL CHECK (length(btrim(sender_team_config_hash)) > 0),
  recipient_team_config_id uuid NOT NULL,
  recipient_team_config_version integer NOT NULL CHECK (recipient_team_config_version > 0),
  recipient_team_config_hash text NOT NULL CHECK (length(btrim(recipient_team_config_hash)) > 0),
  -- Same nullability rationale as `recipient_session_id`: only `persistSend`'s own write
  -- populates the CoreEngine action-log journal correlation; the generic port-level insert does
  -- not have an action-log id to give it.
  action_log_id uuid NULL,
  delivery_state text NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending', 'delivering', 'delivered', 'delivery_blocked')),
  interaction_state text NOT NULL DEFAULT 'open'
    CHECK (interaction_state IN ('open', 'acknowledged', 'replied', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_coordination_message_related_ref_pair_ck
    CHECK ((related_object_type IS NULL) = (related_object_id IS NULL)),
  CONSTRAINT agent_coordination_message_related_object_type_ck
    CHECK (
      related_object_type IS NULL
      OR related_object_type IN ('task', 'ai_chore', 'agent_subprocess_dispatch', 'agent_subprocess_result')
    ),
  CONSTRAINT agent_coordination_message_reply_shape_ck
    CHECK ((kind = 'reply') = (reply_to_message_id IS NOT NULL)),
  CONSTRAINT agent_coordination_message_distinct_participants_ck
    CHECK (sender_employee_id <> recipient_employee_id),
  CONSTRAINT agent_coordination_message_sender_fk
    FOREIGN KEY (tenant_id, sender_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_recipient_fk
    FOREIGN KEY (tenant_id, recipient_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_recipient_session_fk
    FOREIGN KEY (tenant_id, recipient_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_action_log_fk
    FOREIGN KEY (tenant_id, action_log_id)
    REFERENCES public.action_log(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_tenant_id_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT agent_coordination_message_conversation_fk
    FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES public.agent_coordination_message(tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT agent_coordination_message_reply_fk
    FOREIGN KEY (tenant_id, reply_to_message_id)
    REFERENCES public.agent_coordination_message(tenant_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX agent_coordination_message_sender_idempotency_uq
  ON public.agent_coordination_message (tenant_id, sender_employee_id, idempotency_key);

CREATE INDEX agent_coordination_message_recipient_open_idx
  ON public.agent_coordination_message (
    tenant_id,
    recipient_employee_id,
    interaction_state,
    created_at DESC
  );

CREATE INDEX agent_coordination_message_conversation_idx
  ON public.agent_coordination_message (tenant_id, conversation_id, created_at);

ALTER TABLE public.agent_coordination_message OWNER TO sara_migration_admin;
ALTER TABLE public.agent_coordination_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_coordination_message FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_coordination_message FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.agent_coordination_message FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON public.agent_coordination_message TO sara_app, service_role;

-- One row per outstanding `message_reply` wait, scoped to exactly the
-- `MailboxReplyWaitRepositoryPort` shape (insertRequestedWait / resolveByReply). This is
-- deliberately not the generic P07 `agent_session_wait` park table — that table is itself
-- unreachable today (no `database/migrations/*.sql` exists for it; see
-- apps/core/src/ai-employees/canonical/runtime/WaitRequestService.ts's own fence comment)
-- and standing it up is a separate, larger piece of work than this send-path step.
CREATE TABLE public.agent_coordination_message_reply_wait (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  request_message_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  sender_employee_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'message_reply' CHECK (kind = 'message_reply'),
  deadline timestamptz NULL CHECK (deadline IS NULL),
  escalation text NOT NULL DEFAULT 'notify' CHECK (escalation = 'notify'),
  implicit_timer boolean NOT NULL DEFAULT false CHECK (implicit_timer = false),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  reply_message_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz NULL,
  PRIMARY KEY (tenant_id, request_message_id),
  CONSTRAINT agent_coordination_message_reply_wait_resolved_shape_ck
    CHECK (
      (status = 'open' AND reply_message_id IS NULL AND resolved_at IS NULL)
      OR (status = 'resolved' AND reply_message_id IS NOT NULL AND resolved_at IS NOT NULL)
    ),
  CONSTRAINT agent_coordination_message_reply_wait_request_fk
    FOREIGN KEY (tenant_id, request_message_id)
    REFERENCES public.agent_coordination_message(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_reply_wait_conversation_fk
    FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES public.agent_coordination_message(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_reply_wait_reply_fk
    FOREIGN KEY (tenant_id, reply_message_id)
    REFERENCES public.agent_coordination_message(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_coordination_message_reply_wait_sender_fk
    FOREIGN KEY (tenant_id, sender_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX agent_coordination_message_reply_wait_conversation_idx
  ON public.agent_coordination_message_reply_wait (tenant_id, conversation_id)
  WHERE status = 'open';

ALTER TABLE public.agent_coordination_message_reply_wait OWNER TO sara_migration_admin;
ALTER TABLE public.agent_coordination_message_reply_wait ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_coordination_message_reply_wait FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_coordination_message_reply_wait FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.agent_coordination_message_reply_wait FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE ON public.agent_coordination_message_reply_wait TO sara_app, service_role;
