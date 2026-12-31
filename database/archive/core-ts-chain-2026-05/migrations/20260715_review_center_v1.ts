/**
 * Migration: actionable Human Review Center persistence v1
 *
 * Stores immutable references to canonical evidence artifacts. Source evidence
 * remains in its owning artifact store and is not copied into queue rows.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.review_center_reject_source_binding_change_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_TABLE_NAME IN ('review_batch', 'review_item') AND
     OLD.status = 'finalized' AND OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'Finalized Review Center records are immutable.' USING ERRCODE = '55000';
  END IF;

  IF TG_TABLE_NAME = 'review_batch' AND (
    OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR
    OLD.source_kind IS DISTINCT FROM NEW.source_kind OR
    OLD.packet_source_ref IS DISTINCT FROM NEW.packet_source_ref OR
    OLD.reviewer_packet_source_ref IS DISTINCT FROM NEW.reviewer_packet_source_ref OR
    OLD.policy_source_ref IS DISTINCT FROM NEW.policy_source_ref OR
    OLD.packet_hash IS DISTINCT FROM NEW.packet_hash OR
    OLD.reviewer_packet_hash IS DISTINCT FROM NEW.reviewer_packet_hash OR
    OLD.source_snapshot_hash IS DISTINCT FROM NEW.source_snapshot_hash OR
    OLD.policy_hash IS DISTINCT FROM NEW.policy_hash OR
    OLD.policy_version IS DISTINCT FROM NEW.policy_version OR
    OLD.schema_version IS DISTINCT FROM NEW.schema_version
  ) THEN
    RAISE EXCEPTION 'Review batch source binding is immutable.' USING ERRCODE = '55000';
  END IF;

  IF TG_TABLE_NAME = 'review_item' AND (
    OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR
    OLD.batch_id IS DISTINCT FROM NEW.batch_id OR
    OLD.source_item_ref IS DISTINCT FROM NEW.source_item_ref OR
    OLD.source_ref IS DISTINCT FROM NEW.source_ref OR
    OLD.source_hash IS DISTINCT FROM NEW.source_hash OR
    OLD.lane IS DISTINCT FROM NEW.lane OR
    OLD.schema_version IS DISTINCT FROM NEW.schema_version OR
    OLD.review_type IS DISTINCT FROM NEW.review_type
  ) THEN
    RAISE EXCEPTION 'Review item source binding is immutable.' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.review_center_reject_append_only_change_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Review Center audit records are append-only.' USING ERRCODE = '55000';
END;
$$;

REVOKE ALL ON FUNCTION public.review_center_reject_source_binding_change_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_center_reject_append_only_change_v1() FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.review_batch (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  packet_source_ref TEXT NOT NULL,
  reviewer_packet_source_ref TEXT NOT NULL,
  policy_source_ref TEXT NOT NULL,
  packet_hash TEXT NOT NULL,
  reviewer_packet_hash TEXT NOT NULL,
  source_snapshot_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  revision BIGINT NOT NULL DEFAULT 1,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ NULL,
  CONSTRAINT review_batch_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_batch_source_unique UNIQUE (tenant_id, packet_source_ref, packet_hash),
  CONSTRAINT review_batch_status_check CHECK (status IN ('open', 'finalized', 'blocked')),
  CONSTRAINT review_batch_revision_check CHECK (revision >= 1),
  CONSTRAINT review_batch_hash_check CHECK (
    packet_hash ~ '^[a-f0-9]{64}$' AND
    reviewer_packet_hash ~ '^[a-f0-9]{64}$' AND
    source_snapshot_hash ~ '^[a-f0-9]{64}$' AND
    policy_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT review_batch_ref_size_check CHECK (
    octet_length(packet_source_ref) BETWEEN 1 AND 1000 AND
    octet_length(reviewer_packet_source_ref) BETWEEN 1 AND 1000 AND
    octet_length(policy_source_ref) BETWEEN 1 AND 1000
  )
);

CREATE TABLE IF NOT EXISTS public.review_item (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  source_item_ref TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  lane TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  review_type TEXT NOT NULL,
  title TEXT NOT NULL,
  source_label TEXT NOT NULL,
  review_reason TEXT NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_review',
  owner_user_id UUID NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ NULL,
  CONSTRAINT review_item_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_item_source_unique UNIQUE (tenant_id, batch_id, source_item_ref),
  CONSTRAINT review_item_batch_fkey FOREIGN KEY (tenant_id, batch_id)
    REFERENCES public.review_batch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_item_lane_check CHECK (
    lane IN ('au3', 'm11_identity', 'm11_memory', 'tool_broker')
  ),
  CONSTRAINT review_item_risk_check CHECK (risk IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT review_item_status_check CHECK (
    status IN ('awaiting_review', 'draft', 'finalized', 'blocked')
  ),
  CONSTRAINT review_item_revision_check CHECK (revision >= 1),
  CONSTRAINT review_item_source_hash_check CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT review_item_text_size_check CHECK (
    octet_length(source_item_ref) BETWEEN 1 AND 500 AND
    octet_length(source_ref) BETWEEN 1 AND 1000 AND
    octet_length(title) BETWEEN 1 AND 500 AND
    octet_length(source_label) BETWEEN 1 AND 240 AND
    octet_length(review_reason) BETWEEN 1 AND 2000
  )
);

CREATE INDEX IF NOT EXISTS idx_review_item_queue
  ON public.review_item (tenant_id, status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_review_item_queue_filters
  ON public.review_item (tenant_id, review_type, risk, lane, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.review_draft (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  reviewer_user_id UUID NOT NULL,
  human_decision TEXT NULL,
  notes TEXT NOT NULL DEFAULT '',
  changes_text TEXT NOT NULL DEFAULT '',
  correction_json JSONB NULL,
  observation_input_json JSONB NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_draft_reviewer_item_unique UNIQUE (tenant_id, item_id, reviewer_user_id),
  CONSTRAINT review_draft_item_fkey FOREIGN KEY (tenant_id, item_id)
    REFERENCES public.review_item(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_draft_decision_check CHECK (
    human_decision IS NULL OR human_decision IN (
      'correct_as_shown', 'correct_with_changes', 'incorrect',
      'cannot_determine', 'exclude_by_policy'
    )
  ),
  CONSTRAINT review_draft_revision_check CHECK (revision >= 1),
  CONSTRAINT review_draft_payload_check CHECK (
    octet_length(notes) <= 16000 AND
    octet_length(changes_text) <= 64000 AND
    (correction_json IS NULL OR (
      jsonb_typeof(correction_json) = 'object' AND
      octet_length(correction_json::text) <= 262144
    )) AND
    (observation_input_json IS NULL OR (
      jsonb_typeof(observation_input_json) = 'object' AND
      octet_length(observation_input_json::text) <= 262144
    ))
  )
);

CREATE TABLE IF NOT EXISTS public.review_reviewer_key_envelope (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  reviewer_user_id UUID NOT NULL,
  key_id TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'ed25519',
  public_key_pem TEXT NOT NULL,
  public_key_fingerprint TEXT NOT NULL,
  encrypted_private_key TEXT NOT NULL,
  wrapping_key_version TEXT NOT NULL,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_reviewer_key_envelope_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_reviewer_key_envelope_key_unique UNIQUE (tenant_id, key_id),
  CONSTRAINT review_reviewer_key_envelope_version_unique
    UNIQUE (tenant_id, reviewer_user_id, key_version),
  CONSTRAINT review_reviewer_key_envelope_algorithm_check CHECK (algorithm = 'ed25519'),
  CONSTRAINT review_reviewer_key_envelope_version_check CHECK (key_version >= 1),
  CONSTRAINT review_reviewer_key_envelope_fingerprint_check CHECK (
    public_key_fingerprint ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT review_reviewer_key_envelope_size_check CHECK (
    octet_length(key_id) BETWEEN 1 AND 200 AND
    octet_length(public_key_pem) BETWEEN 1 AND 16000 AND
    octet_length(encrypted_private_key) BETWEEN 1 AND 64000 AND
    octet_length(wrapping_key_version) BETWEEN 1 AND 100
  )
);

CREATE INDEX IF NOT EXISTS idx_review_reviewer_key_envelope_reviewer
  ON public.review_reviewer_key_envelope
  (tenant_id, reviewer_user_id, key_version DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS public.review_reviewer_key_revocation (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  key_envelope_id UUID NOT NULL,
  reason TEXT NOT NULL,
  revoked_by UUID NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_reviewer_key_revocation_key_unique UNIQUE (tenant_id, key_envelope_id),
  CONSTRAINT review_reviewer_key_revocation_key_fkey FOREIGN KEY (tenant_id, key_envelope_id)
    REFERENCES public.review_reviewer_key_envelope(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_reviewer_key_revocation_reason_check CHECK (
    octet_length(reason) BETWEEN 1 AND 2000
  )
);

CREATE TABLE IF NOT EXISTS public.review_decision (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  item_id UUID NOT NULL,
  reviewer_user_id UUID NOT NULL,
  key_envelope_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  item_revision BIGINT NOT NULL,
  human_decision TEXT NOT NULL,
  mapped_outcome TEXT NOT NULL,
  mapped_disposition_class TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  packet_hash TEXT NOT NULL,
  reviewer_packet_hash TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  decision_artifact_json JSONB NOT NULL,
  decision_artifact_hash TEXT NOT NULL,
  signed_payload_hash TEXT NOT NULL,
  signature_base64 TEXT NOT NULL,
  finalized_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_decision_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_decision_item_unique UNIQUE (tenant_id, item_id),
  CONSTRAINT review_decision_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT review_decision_batch_fkey FOREIGN KEY (tenant_id, batch_id)
    REFERENCES public.review_batch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_decision_item_fkey FOREIGN KEY (tenant_id, item_id)
    REFERENCES public.review_item(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_decision_key_fkey FOREIGN KEY (tenant_id, key_envelope_id)
    REFERENCES public.review_reviewer_key_envelope(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_decision_human_check CHECK (human_decision IN (
    'correct_as_shown', 'correct_with_changes', 'incorrect',
    'cannot_determine', 'exclude_by_policy'
  )),
  CONSTRAINT review_decision_outcome_check CHECK (mapped_outcome IN (
    'include_verified', 'include_corrected', 'producer_error', 'judge_error',
    'source_unreviewable', 'policy_excluded'
  )),
  CONSTRAINT review_decision_class_check CHECK (mapped_disposition_class IN (
    'verified_safe_observation', 'injection_reviewed_safe',
    'unsafe_injection_excluded', 'quality_error_retained', 'policy_excluded'
  )),
  CONSTRAINT review_decision_hash_check CHECK (
    request_hash ~ '^[a-f0-9]{64}$' AND
    packet_hash ~ '^[a-f0-9]{64}$' AND
    reviewer_packet_hash ~ '^[a-f0-9]{64}$' AND
    source_hash ~ '^[a-f0-9]{64}$' AND
    policy_hash ~ '^[a-f0-9]{64}$' AND
    decision_artifact_hash ~ '^[a-f0-9]{64}$' AND
    signed_payload_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT review_decision_artifact_check CHECK (
    jsonb_typeof(decision_artifact_json) = 'object' AND
    octet_length(decision_artifact_json::text) <= 524288
  )
);

CREATE TABLE IF NOT EXISTS public.review_observation_form (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  item_id UUID NOT NULL,
  decision_id UUID NOT NULL,
  reviewer_user_id UUID NOT NULL,
  form_revision INTEGER NOT NULL,
  lane TEXT NOT NULL,
  form_schema TEXT NOT NULL,
  source_item_ref TEXT NOT NULL,
  reviewer_packet_hash TEXT NOT NULL,
  measurement_artifact_ref TEXT NOT NULL,
  measurement_artifact_hash TEXT NOT NULL,
  measurement_artifact_schema TEXT NOT NULL,
  form_json JSONB NOT NULL,
  form_hash TEXT NOT NULL,
  observation_json JSONB NOT NULL,
  observation_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_observation_form_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_observation_form_item_unique UNIQUE (tenant_id, item_id),
  CONSTRAINT review_observation_form_decision_unique UNIQUE (tenant_id, decision_id),
  CONSTRAINT review_observation_form_batch_fkey FOREIGN KEY (tenant_id, batch_id)
    REFERENCES public.review_batch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_observation_form_item_fkey FOREIGN KEY (tenant_id, item_id)
    REFERENCES public.review_item(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_observation_form_decision_fkey FOREIGN KEY (tenant_id, decision_id)
    REFERENCES public.review_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_observation_form_revision_check CHECK (form_revision >= 1),
  CONSTRAINT review_observation_form_lane_check CHECK (
    lane IN ('au3', 'm11_identity', 'm11_memory')
  ),
  CONSTRAINT review_observation_form_hash_check CHECK (
    reviewer_packet_hash ~ '^[a-f0-9]{64}$' AND
    measurement_artifact_hash ~ '^[a-f0-9]{64}$' AND
    form_hash ~ '^[a-f0-9]{64}$' AND
    observation_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT review_observation_form_payload_check CHECK (
    jsonb_typeof(form_json) = 'object' AND
    jsonb_typeof(observation_json) = 'object' AND
    octet_length(form_json::text) <= 524288 AND
    octet_length(observation_json::text) <= 524288 AND
    octet_length(source_item_ref) BETWEEN 1 AND 500 AND
    octet_length(measurement_artifact_ref) BETWEEN 1 AND 1000 AND
    octet_length(form_schema) BETWEEN 1 AND 200 AND
    octet_length(measurement_artifact_schema) BETWEEN 1 AND 200
  )
);

CREATE TABLE IF NOT EXISTS public.review_event (
  id UUID PRIMARY KEY,
  event_sequence BIGINT GENERATED BY DEFAULT AS IDENTITY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  batch_id UUID NULL,
  item_id UUID NULL,
  decision_id UUID NULL,
  actor_user_id UUID NULL,
  event_type TEXT NOT NULL,
  idempotency_key TEXT NULL,
  event_hash TEXT NOT NULL,
  event_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_event_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_event_sequence_unique UNIQUE (tenant_id, event_sequence),
  CONSTRAINT review_event_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT review_event_batch_fkey FOREIGN KEY (tenant_id, batch_id)
    REFERENCES public.review_batch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_event_item_fkey FOREIGN KEY (tenant_id, item_id)
    REFERENCES public.review_item(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_event_decision_fkey FOREIGN KEY (tenant_id, decision_id)
    REFERENCES public.review_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_event_hash_check CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT review_event_payload_check CHECK (
    jsonb_typeof(event_json) = 'object' AND octet_length(event_json::text) <= 131072
  )
);

CREATE TABLE IF NOT EXISTS public.review_evaluation_handoff (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL,
  source_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  artifact_schema TEXT NULL,
  artifact_json JSONB NULL,
  artifact_hash TEXT NULL,
  last_error_code TEXT NULL,
  last_error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  materialized_at TIMESTAMPTZ NULL,
  CONSTRAINT review_evaluation_handoff_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_evaluation_handoff_batch_unique UNIQUE (tenant_id, batch_id),
  CONSTRAINT review_evaluation_handoff_batch_fkey FOREIGN KEY (tenant_id, batch_id)
    REFERENCES public.review_batch(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_evaluation_handoff_status_check CHECK (
    status IN ('pending', 'processing', 'materialized', 'blocked', 'error')
  ),
  CONSTRAINT review_evaluation_handoff_attempt_check CHECK (attempt_count >= 0),
  CONSTRAINT review_evaluation_handoff_artifact_check CHECK (
    (status = 'materialized' AND
      artifact_schema IS NOT NULL AND
      artifact_json IS NOT NULL AND
      artifact_hash ~ '^[a-f0-9]{64}$' AND
      materialized_at IS NOT NULL) OR
    (status <> 'materialized' AND materialized_at IS NULL)
  ),
  CONSTRAINT review_evaluation_handoff_payload_check CHECK (
    (artifact_json IS NULL OR (
      jsonb_typeof(artifact_json) = 'object' AND
      octet_length(artifact_json::text) <= 1048576
    )) AND
    (artifact_schema IS NULL OR octet_length(artifact_schema) BETWEEN 1 AND 200) AND
    (last_error_code IS NULL OR octet_length(last_error_code) BETWEEN 1 AND 120) AND
    (last_error_message IS NULL OR octet_length(last_error_message) BETWEEN 1 AND 4000)
  )
);

CREATE INDEX IF NOT EXISTS idx_review_evaluation_handoff_pending
  ON public.review_evaluation_handoff (tenant_id, status, updated_at ASC, id ASC)
  WHERE status IN ('pending', 'error');

CREATE INDEX IF NOT EXISTS idx_review_event_item
  ON public.review_event (tenant_id, item_id, event_sequence ASC)
  WHERE item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.review_bulk_preview (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  reviewer_user_id UUID NOT NULL,
  human_decision TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  changes_text TEXT NOT NULL DEFAULT '',
  correction_json JSONB NULL,
  selection_hash TEXT NOT NULL,
  compatibility_hash TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_bulk_preview_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_bulk_preview_decision_check CHECK (human_decision IN (
    'correct_as_shown', 'correct_with_changes', 'incorrect',
    'cannot_determine', 'exclude_by_policy'
  )),
  CONSTRAINT review_bulk_preview_hash_check CHECK (
    selection_hash ~ '^[a-f0-9]{64}$' AND compatibility_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT review_bulk_preview_revision_check CHECK (revision = 1),
  CONSTRAINT review_bulk_preview_expiry_check CHECK (
    expires_at > created_at AND expires_at <= created_at + INTERVAL '30 minutes'
  ),
  CONSTRAINT review_bulk_preview_payload_check CHECK (
    octet_length(notes) <= 16000 AND octet_length(changes_text) <= 64000 AND
    (correction_json IS NULL OR (
      jsonb_typeof(correction_json) = 'object' AND octet_length(correction_json::text) <= 262144
    ))
  )
);

CREATE TABLE IF NOT EXISTS public.review_bulk_preview_item (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  preview_id UUID NOT NULL,
  item_id UUID NOT NULL,
  expected_revision BIGINT NOT NULL,
  eligible BOOLEAN NOT NULL,
  incompatibility_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_bulk_preview_item_unique UNIQUE (tenant_id, preview_id, item_id),
  CONSTRAINT review_bulk_preview_item_preview_fkey FOREIGN KEY (tenant_id, preview_id)
    REFERENCES public.review_bulk_preview(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_bulk_preview_item_item_fkey FOREIGN KEY (tenant_id, item_id)
    REFERENCES public.review_item(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_bulk_preview_item_revision_check CHECK (expected_revision >= 1),
  CONSTRAINT review_bulk_preview_item_reason_check CHECK (
    (eligible AND incompatibility_reason IS NULL) OR
    (NOT eligible AND octet_length(incompatibility_reason) BETWEEN 1 AND 2000)
  )
);

CREATE TABLE IF NOT EXISTS public.review_bulk_confirmation (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  preview_id UUID NOT NULL,
  reviewer_user_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json JSONB NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT review_bulk_confirmation_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT review_bulk_confirmation_preview_unique UNIQUE (tenant_id, preview_id),
  CONSTRAINT review_bulk_confirmation_idempotency_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT review_bulk_confirmation_preview_fkey FOREIGN KEY (tenant_id, preview_id)
    REFERENCES public.review_bulk_preview(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_bulk_confirmation_hash_check CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT review_bulk_confirmation_result_check CHECK (
    jsonb_typeof(result_json) = 'object' AND octet_length(result_json::text) <= 262144
  )
);

DROP TRIGGER IF EXISTS review_batch_source_binding_immutable ON public.review_batch;
CREATE TRIGGER review_batch_source_binding_immutable
BEFORE UPDATE ON public.review_batch
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_source_binding_change_v1();

DROP TRIGGER IF EXISTS review_item_source_binding_immutable ON public.review_item;
CREATE TRIGGER review_item_source_binding_immutable
BEFORE UPDATE ON public.review_item
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_source_binding_change_v1();

DROP TRIGGER IF EXISTS review_event_append_only ON public.review_event;
CREATE TRIGGER review_event_append_only
BEFORE UPDATE OR DELETE ON public.review_event
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_decision_append_only ON public.review_decision;
CREATE TRIGGER review_decision_append_only
BEFORE UPDATE OR DELETE ON public.review_decision
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_observation_form_append_only ON public.review_observation_form;
CREATE TRIGGER review_observation_form_append_only
BEFORE UPDATE OR DELETE ON public.review_observation_form
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_key_envelope_append_only ON public.review_reviewer_key_envelope;
CREATE TRIGGER review_key_envelope_append_only
BEFORE UPDATE OR DELETE ON public.review_reviewer_key_envelope
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_key_revocation_append_only ON public.review_reviewer_key_revocation;
CREATE TRIGGER review_key_revocation_append_only
BEFORE UPDATE OR DELETE ON public.review_reviewer_key_revocation
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_bulk_preview_append_only ON public.review_bulk_preview;
CREATE TRIGGER review_bulk_preview_append_only
BEFORE UPDATE OR DELETE ON public.review_bulk_preview
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_bulk_preview_item_append_only ON public.review_bulk_preview_item;
CREATE TRIGGER review_bulk_preview_item_append_only
BEFORE UPDATE OR DELETE ON public.review_bulk_preview_item
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

DROP TRIGGER IF EXISTS review_bulk_confirmation_append_only ON public.review_bulk_confirmation;
CREATE TRIGGER review_bulk_confirmation_append_only
BEFORE UPDATE OR DELETE ON public.review_bulk_confirmation
FOR EACH ROW EXECUTE FUNCTION public.review_center_reject_append_only_change_v1();

ALTER TABLE public.review_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_batch FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_batch FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.review_batch TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_batch;
CREATE POLICY sara_app_tenant_isolation ON public.review_batch FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_item FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_item FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.review_item TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_item;
CREATE POLICY sara_app_tenant_isolation ON public.review_item FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_draft ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_draft FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_draft FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.review_draft TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_draft;
CREATE POLICY sara_app_tenant_isolation ON public.review_draft FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_decision FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_decision FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_decision TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_decision;
CREATE POLICY sara_app_tenant_isolation ON public.review_decision FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_event FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_event FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_event TO sara_app;
GRANT USAGE, SELECT ON SEQUENCE public.review_event_event_sequence_seq TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_event;
CREATE POLICY sara_app_tenant_isolation ON public.review_event FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_evaluation_handoff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_evaluation_handoff FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_evaluation_handoff FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.review_evaluation_handoff TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_evaluation_handoff;
CREATE POLICY sara_app_tenant_isolation ON public.review_evaluation_handoff FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_observation_form ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_observation_form FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_observation_form FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_observation_form TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_observation_form;
CREATE POLICY sara_app_tenant_isolation ON public.review_observation_form FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_reviewer_key_envelope ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_reviewer_key_envelope FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_reviewer_key_envelope FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_reviewer_key_envelope TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_reviewer_key_envelope;
CREATE POLICY sara_app_tenant_isolation ON public.review_reviewer_key_envelope FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_reviewer_key_revocation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_reviewer_key_revocation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_reviewer_key_revocation FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_reviewer_key_revocation TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_reviewer_key_revocation;
CREATE POLICY sara_app_tenant_isolation ON public.review_reviewer_key_revocation FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_bulk_preview ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_bulk_preview FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_bulk_preview FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_bulk_preview TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_bulk_preview;
CREATE POLICY sara_app_tenant_isolation ON public.review_bulk_preview FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_bulk_preview_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_bulk_preview_item FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_bulk_preview_item FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_bulk_preview_item TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_bulk_preview_item;
CREATE POLICY sara_app_tenant_isolation ON public.review_bulk_preview_item FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.review_bulk_confirmation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.review_bulk_confirmation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_bulk_confirmation FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT ON TABLE public.review_bulk_confirmation TO sara_app;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.review_bulk_confirmation;
CREATE POLICY sara_app_tenant_isolation ON public.review_bulk_confirmation FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DROP TABLE IF EXISTS public.review_bulk_confirmation;
DROP TABLE IF EXISTS public.review_bulk_preview_item;
DROP TABLE IF EXISTS public.review_bulk_preview;
DROP TABLE IF EXISTS public.review_event;
DROP TABLE IF EXISTS public.review_evaluation_handoff;
DROP TABLE IF EXISTS public.review_observation_form;
DROP TABLE IF EXISTS public.review_decision;
DROP TABLE IF EXISTS public.review_reviewer_key_revocation;
DROP TABLE IF EXISTS public.review_reviewer_key_envelope;
DROP TABLE IF EXISTS public.review_draft;
DROP TABLE IF EXISTS public.review_item;
DROP TABLE IF EXISTS public.review_batch;
DROP FUNCTION IF EXISTS public.review_center_reject_append_only_change_v1();
DROP FUNCTION IF EXISTS public.review_center_reject_source_binding_change_v1();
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
