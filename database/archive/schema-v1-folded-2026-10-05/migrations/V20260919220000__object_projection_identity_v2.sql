-- ProjectMem #1213 / AU6 object-wiki projection identity repair on active Schema V1.
--
-- Pause every projection writer before applying this migration. Existing foreign heads are repaired
-- through the immutable transition fence before the stronger object-aware current-pointer FK is
-- installed. Do not replace this with a direct head UPDATE: object_projection_head_fence_v1
-- requires one matching transition per version increment.
--
-- The identity-v2 application writer is required for normal successful projection writes. The
-- migration repairs pre-existing foreign heads; it does not make the legacy writer successful
-- afterward because that writer can still omit object_ref_id from its identity hash. If deployment
-- orchestration requires a temporary legacy-worker start after this migration has committed and
-- passed its postconditions, the known collision path fails closed at the composite FK and rolls
-- back its transaction; expect failed-write noise until the identity-v2 writer is deployed.
--
-- This is the active Schema V1 delivery. The corresponding file under database/forward/migrations
-- is archive-only and is retained for disposable v2/rehearsal coverage.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.object_projection
  ADD CONSTRAINT object_projection_object_identity_unique
  UNIQUE (tenant_id, workspace_key, object_ref_id, id);

CREATE TEMP TABLE object_projection_identity_repairs (
  head_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  workspace_key UUID NOT NULL,
  object_ref_id UUID NOT NULL,
  projection_type TEXT NOT NULL,
  language TEXT NOT NULL,
  head_key_hash BYTEA NOT NULL,
  prior_projection_id UUID NOT NULL,
  prior_exposure_state TEXT NOT NULL,
  expected_head_version BIGINT NOT NULL,
  winning_operation_id UUID NOT NULL,
  writer_decision_id UUID NOT NULL,
  writer_decision_revision TEXT NOT NULL,
  selection_revision TEXT NOT NULL
) ON COMMIT DROP;

INSERT INTO object_projection_identity_repairs (
  head_id,
  tenant_id,
  workspace_key,
  object_ref_id,
  projection_type,
  language,
  head_key_hash,
  prior_projection_id,
  prior_exposure_state,
  expected_head_version,
  winning_operation_id,
  writer_decision_id,
  writer_decision_revision,
  selection_revision
)
SELECT
  head.id,
  head.tenant_id,
  head.workspace_key,
  head.object_ref_id,
  head.projection_type,
  head.language,
  head.head_key_hash,
  head.current_projection_id,
  head.exposure_state,
  head.head_version,
  gen_random_uuid(),
  head.writer_decision_id,
  head.writer_decision_revision,
  head.selection_revision
FROM public.object_projection_head AS head
JOIN public.object_projection AS projection
  ON projection.tenant_id = head.tenant_id
 AND projection.workspace_key = head.workspace_key
 AND projection.id = head.current_projection_id
WHERE projection.object_ref_id IS DISTINCT FROM head.object_ref_id;

INSERT INTO public.object_projection_transition (
  tenant_id,
  workspace_key,
  object_ref_id,
  projection_type,
  language,
  head_key_hash,
  prior_projection_id,
  new_projection_id,
  prior_exposure_state,
  new_exposure_state,
  expected_head_version,
  resulting_head_version,
  reason_code,
  source_operation_id,
  writer_decision_id,
  writer_decision_revision,
  selection_revision
)
SELECT
  repair.tenant_id,
  repair.workspace_key,
  repair.object_ref_id,
  repair.projection_type,
  repair.language,
  repair.head_key_hash,
  repair.prior_projection_id,
  NULL,
  repair.prior_exposure_state,
  'stale',
  repair.expected_head_version,
  repair.expected_head_version + 1,
  'OBJECT_PROJECTION_IDENTITY_V2_FOREIGN_HEAD_REPAIR',
  repair.winning_operation_id,
  repair.writer_decision_id,
  repair.writer_decision_revision,
  repair.selection_revision
FROM object_projection_identity_repairs AS repair;

UPDATE public.object_projection_head AS head
SET current_projection_id = NULL,
    exposure_state = 'stale',
    head_version = repair.expected_head_version + 1,
    winning_operation_id = repair.winning_operation_id,
    updated_at = transaction_timestamp()
FROM object_projection_identity_repairs AS repair
WHERE head.id = repair.head_id;

ALTER TABLE public.object_projection_head
  DROP CONSTRAINT object_projection_head_current_fkey;

ALTER TABLE public.object_projection_head
  ADD CONSTRAINT object_projection_head_current_fkey
  FOREIGN KEY (tenant_id, workspace_key, object_ref_id, current_projection_id)
  REFERENCES public.object_projection (tenant_id, workspace_key, object_ref_id, id)
  ON DELETE RESTRICT
  NOT VALID;

ALTER TABLE public.object_projection_head
  VALIDATE CONSTRAINT object_projection_head_current_fkey;

DO $object_projection_identity_v2_postcondition$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.object_projection_head AS head
    JOIN public.object_projection AS projection
      ON projection.tenant_id = head.tenant_id
     AND projection.workspace_key = head.workspace_key
     AND projection.id = head.current_projection_id
    WHERE projection.object_ref_id IS DISTINCT FROM head.object_ref_id
  ) THEN
    RAISE EXCEPTION 'object projection identity v2 repair left a foreign current head';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.object_projection'::regclass
      AND conname = 'object_projection_object_identity_unique'
      AND contype = 'u'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'object projection object-aware unique constraint is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.object_projection_head'::regclass
      AND conname = 'object_projection_head_current_fkey'
      AND contype = 'f'
      AND convalidated
      AND pg_get_constraintdef(oid, false) =
        'FOREIGN KEY (tenant_id, workspace_key, object_ref_id, current_projection_id) REFERENCES object_projection(tenant_id, workspace_key, object_ref_id, id) ON DELETE RESTRICT'
  ) THEN
    RAISE EXCEPTION 'object projection current-head FK is not object-aware and validated';
  END IF;
END
$object_projection_identity_v2_postcondition$;
