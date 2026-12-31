-- Reissued after the immutable Database v2 adoption root; the pre-cut file is audit-only.
-- Semantic Memory F1 payload-encryption schema contract.
-- This migration activates no semantic capability or runtime path.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

LOCK TABLE
  public.atomic_unit_candidate,
  public.atomic_unit_candidate_evidence,
  public.atomic_unit,
  public.atomic_unit_evidence,
  public.object_projection
IN ACCESS EXCLUSIVE MODE;

-- Forced RLS also applies to the canonical non-bypass migration owner. These policies exist only
-- inside this transaction: they make the preflight honest, remain invisible to concurrent
-- sessions, and are removed before commit. An exception rolls the entire transaction back.
CREATE POLICY semantic_payload_migration_candidate_preflight
  ON public.atomic_unit_candidate
  FOR SELECT
  TO sara_migration_admin
  USING (TRUE);

CREATE POLICY semantic_payload_migration_candidate_evidence_preflight
  ON public.atomic_unit_candidate_evidence
  FOR SELECT
  TO sara_migration_admin
  USING (TRUE);

CREATE POLICY semantic_payload_migration_unit_preflight
  ON public.atomic_unit
  FOR SELECT
  TO sara_migration_admin
  USING (TRUE);

CREATE POLICY semantic_payload_migration_evidence_preflight
  ON public.atomic_unit_evidence
  FOR SELECT
  TO sara_migration_admin
  USING (TRUE);

CREATE POLICY semantic_payload_migration_projection_preflight
  ON public.object_projection
  FOR SELECT
  TO sara_migration_admin
  USING (TRUE);

DO $semantic_payload_encryption_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate
    WHERE value_ciphertext IS NOT NULL
       OR value_key_version IS NOT NULL
       OR qualifiers_ciphertext IS NOT NULL
       OR qualifiers_key_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Semantic payload key-version conversion refused: candidate encrypted state exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate_evidence
    WHERE locator_ciphertext IS NOT NULL
       OR locator_key_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Semantic payload key-version conversion refused: candidate evidence encrypted state exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.atomic_unit
    WHERE value_ciphertext IS NOT NULL
       OR value_key_version IS NOT NULL
       OR qualifiers_ciphertext IS NOT NULL
       OR qualifiers_key_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Semantic payload key-version conversion refused: durable Unit encrypted state exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.atomic_unit_evidence
    WHERE locator_ciphertext IS NOT NULL
       OR locator_key_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Semantic payload key-version conversion refused: durable evidence encrypted state exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.object_projection
    WHERE content_ciphertext IS NOT NULL
       OR content_key_version IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'Semantic payload key-version conversion refused: encrypted projection state exists'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.object_projection
    WHERE content_json IS NULL
       OR jsonb_typeof(content_json) IS DISTINCT FROM 'object'
       OR NULLIF(btrim(content_json->>'record_type'), '') IS NULL
       OR char_length(btrim(content_json->>'record_type')) > 160
  ) THEN
    RAISE EXCEPTION
      'Projection record_type cannot be derived safely from existing plaintext projections'
      USING ERRCODE = '23514';
  END IF;
END
$semantic_payload_encryption_preflight$;

DROP POLICY semantic_payload_migration_candidate_preflight
  ON public.atomic_unit_candidate;
DROP POLICY semantic_payload_migration_candidate_evidence_preflight
  ON public.atomic_unit_candidate_evidence;
DROP POLICY semantic_payload_migration_unit_preflight
  ON public.atomic_unit;
DROP POLICY semantic_payload_migration_evidence_preflight
  ON public.atomic_unit_evidence;
DROP POLICY semantic_payload_migration_projection_preflight
  ON public.object_projection;

-- Populate existing immutable plaintext projections without updating their rows. The generated
-- expression is removed immediately so encrypted writers can supply authenticated structural
-- metadata independently of the encrypted payload.
ALTER TABLE public.object_projection
  ADD COLUMN record_type TEXT
  GENERATED ALWAYS AS (NULLIF(btrim(content_json->>'record_type'), '')) STORED;

ALTER TABLE public.object_projection
  ALTER COLUMN record_type DROP EXPRESSION;

ALTER TABLE public.atomic_unit_candidate
  DROP CONSTRAINT atomic_unit_candidate_value_bounds_check,
  DROP CONSTRAINT atomic_unit_candidate_qualifier_bounds_check;

ALTER TABLE public.atomic_unit_candidate
  ALTER COLUMN value_key_version TYPE TEXT USING value_key_version::TEXT,
  ALTER COLUMN qualifiers_key_version TYPE TEXT USING qualifiers_key_version::TEXT;

ALTER TABLE public.atomic_unit_candidate
  ADD CONSTRAINT atomic_unit_candidate_value_bounds_check CHECK (
    (value_json IS NULL OR pg_column_size(value_json) <= 65536)
    AND (value_ciphertext IS NULL OR octet_length(value_ciphertext) <= 65536)
    AND (value_nonce IS NULL OR octet_length(value_nonce) = 12)
    AND (value_tag IS NULL OR octet_length(value_tag) = 16)
    AND (
      value_key_version IS NULL
      OR (
        char_length(value_key_version) BETWEEN 1 AND 64
        AND value_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  ),
  ADD CONSTRAINT atomic_unit_candidate_qualifier_bounds_check CHECK (
    (qualifiers_json IS NULL OR pg_column_size(qualifiers_json) <= 32768)
    AND (qualifiers_ciphertext IS NULL OR octet_length(qualifiers_ciphertext) <= 32768)
    AND (qualifiers_nonce IS NULL OR octet_length(qualifiers_nonce) = 12)
    AND (qualifiers_tag IS NULL OR octet_length(qualifiers_tag) = 16)
    AND (
      qualifiers_key_version IS NULL
      OR (
        char_length(qualifiers_key_version) BETWEEN 1 AND 64
        AND qualifiers_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  );

ALTER TABLE public.atomic_unit_candidate_evidence
  DROP CONSTRAINT atomic_unit_candidate_evidence_bounds_check;

ALTER TABLE public.atomic_unit_candidate_evidence
  ALTER COLUMN locator_key_version TYPE TEXT USING locator_key_version::TEXT;

ALTER TABLE public.atomic_unit_candidate_evidence
  ADD CONSTRAINT atomic_unit_candidate_evidence_bounds_check CHECK (
    (locator_json IS NULL OR pg_column_size(locator_json) <= 32768)
    AND (locator_ciphertext IS NULL OR octet_length(locator_ciphertext) <= 32768)
    AND (locator_nonce IS NULL OR octet_length(locator_nonce) = 12)
    AND (locator_tag IS NULL OR octet_length(locator_tag) = 16)
    AND (
      locator_key_version IS NULL
      OR (
        char_length(locator_key_version) BETWEEN 1 AND 64
        AND locator_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
    AND jsonb_typeof(policy_snapshot_json) = 'object'
    AND pg_column_size(policy_snapshot_json) <= 32768
  );

ALTER TABLE public.atomic_unit
  DROP CONSTRAINT atomic_unit_value_bounds_check,
  DROP CONSTRAINT atomic_unit_qualifier_bounds_check;

ALTER TABLE public.atomic_unit
  ALTER COLUMN value_key_version TYPE TEXT USING value_key_version::TEXT,
  ALTER COLUMN qualifiers_key_version TYPE TEXT USING qualifiers_key_version::TEXT;

ALTER TABLE public.atomic_unit
  ADD CONSTRAINT atomic_unit_value_bounds_check CHECK (
    (value_json IS NULL OR pg_column_size(value_json) <= 65536)
    AND (value_ciphertext IS NULL OR octet_length(value_ciphertext) <= 65536)
    AND (value_nonce IS NULL OR octet_length(value_nonce) = 12)
    AND (value_tag IS NULL OR octet_length(value_tag) = 16)
    AND (
      value_key_version IS NULL
      OR (
        char_length(value_key_version) BETWEEN 1 AND 64
        AND value_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  ),
  ADD CONSTRAINT atomic_unit_qualifier_bounds_check CHECK (
    (qualifiers_json IS NULL OR pg_column_size(qualifiers_json) <= 32768)
    AND (qualifiers_ciphertext IS NULL OR octet_length(qualifiers_ciphertext) <= 32768)
    AND (qualifiers_nonce IS NULL OR octet_length(qualifiers_nonce) = 12)
    AND (qualifiers_tag IS NULL OR octet_length(qualifiers_tag) = 16)
    AND (
      qualifiers_key_version IS NULL
      OR (
        char_length(qualifiers_key_version) BETWEEN 1 AND 64
        AND qualifiers_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  );

ALTER TABLE public.atomic_unit_evidence
  DROP CONSTRAINT atomic_unit_evidence_locator_bounds_check;

ALTER TABLE public.atomic_unit_evidence
  ALTER COLUMN locator_key_version TYPE TEXT USING locator_key_version::TEXT;

ALTER TABLE public.atomic_unit_evidence
  ADD CONSTRAINT atomic_unit_evidence_locator_bounds_check CHECK (
    (locator_json IS NULL OR pg_column_size(locator_json) <= 32768)
    AND (locator_ciphertext IS NULL OR octet_length(locator_ciphertext) <= 32768)
    AND (locator_nonce IS NULL OR octet_length(locator_nonce) = 12)
    AND (locator_tag IS NULL OR octet_length(locator_tag) = 16)
    AND (
      locator_key_version IS NULL
      OR (
        char_length(locator_key_version) BETWEEN 1 AND 64
        AND locator_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  );

ALTER TABLE public.object_projection
  DROP CONSTRAINT object_projection_bounds_check;

ALTER TABLE public.object_projection
  ALTER COLUMN content_key_version TYPE TEXT USING content_key_version::TEXT;

ALTER TABLE public.object_projection
  ADD CONSTRAINT object_projection_bounds_check CHECK (
    char_length(projection_type) BETWEEN 1 AND 160
    AND char_length(record_type) BETWEEN 1 AND 160
    AND char_length(language) BETWEEN 1 AND 32
    AND char_length(content_schema) BETWEEN 1 AND 200
    AND char_length(selection_revision) BETWEEN 1 AND 200
    AND schema_version > 0
    AND (stale_after IS NULL OR stale_after > generated_at)
    AND (content_ciphertext IS NULL OR octet_length(content_ciphertext) <= 262144)
    AND (content_nonce IS NULL OR octet_length(content_nonce) = 12)
    AND (content_tag IS NULL OR octet_length(content_tag) = 16)
    AND (
      content_key_version IS NULL
      OR (
        char_length(content_key_version) BETWEEN 1 AND 64
        AND content_key_version ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$'
      )
    )
  );

CREATE FUNCTION public.object_projection_set_record_type_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.record_type IS NULL AND NEW.content_json IS NOT NULL THEN
    NEW.record_type := NULLIF(btrim(NEW.content_json->>'record_type'), '');
  END IF;
  NEW.record_type := NULLIF(btrim(NEW.record_type), '');
  IF NEW.record_type IS NULL
     OR char_length(NEW.record_type) > 160 THEN
    RAISE EXCEPTION 'Projection record_type is required and must be at most 160 characters'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.object_projection_set_record_type_v1() FROM PUBLIC;

CREATE TRIGGER object_projection_record_type_v1
BEFORE INSERT ON public.object_projection
FOR EACH ROW EXECUTE FUNCTION public.object_projection_set_record_type_v1();

ALTER TABLE public.object_projection
  ALTER COLUMN record_type SET NOT NULL;

-- The clean baseline owns SECURITY DEFINER functions with the non-login, non-bypass migration
-- role. Give that role exact current-tenant visibility for only the structural relations required
-- by the writer fence. The caller must still establish canonical app.tenant_id context, and forced
-- RLS remains enabled on every relation.
CREATE POLICY semantic_payload_owner_writer_control_select
  ON public.atomic_unit_projection_writer_control
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

-- The immutable candidate/child reservation trigger is owned by the same non-login,
-- non-bypass migration role. Permit only current-tenant reservation rows generated through
-- candidate intake; the registry remains unavailable to sara_app and every direct runtime path.
CREATE POLICY semantic_payload_owner_candidate_key_registry_insert
  ON public.atomic_unit_candidate_key_registry
  FOR INSERT
  TO sara_migration_admin
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  );

-- ON CONFLICT DO NOTHING requires visibility of the conflicting current-tenant reservation even
-- though the trigger never exposes that row to its caller.
CREATE POLICY semantic_payload_owner_candidate_key_registry_select
  ON public.atomic_unit_candidate_key_registry
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

-- Existing AU SECURITY DEFINER functions use this same non-login owner. Forced RLS must therefore
-- grant the owner only the exact current-tenant operations those functions perform. Runtime roles
-- retain their existing grants and cannot use these owner-only policies directly.
CREATE POLICY semantic_payload_owner_fingerprint_key_select
  ON public.atomic_unit_tenant_fingerprint_key
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_fingerprint_key_insert
  ON public.atomic_unit_tenant_fingerprint_key
  FOR INSERT
  TO sara_migration_admin
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_fingerprint_key_update
  ON public.atomic_unit_tenant_fingerprint_key
  FOR UPDATE
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id)
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_candidate_select
  ON public.atomic_unit_candidate
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_candidate_update
  ON public.atomic_unit_candidate
  FOR UPDATE
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id)
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_candidate_source_select
  ON public.atomic_unit_candidate_source
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_candidate_evidence_select
  ON public.atomic_unit_candidate_evidence
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_unit_select
  ON public.atomic_unit
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_derivation_source_select
  ON public.atomic_unit_derivation_source
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_unit_evidence_select
  ON public.atomic_unit_evidence
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

-- SELECT ... FOR SHARE also requires an applicable UPDATE policy. The relation's canonical
-- transition trigger remains the mutation authority; this policy only lets the non-login definer
-- lock the exact current-tenant row that it has already selected.
CREATE POLICY semantic_payload_owner_writer_control_lock
  ON public.atomic_unit_projection_writer_control
  FOR UPDATE
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id)
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_select
  ON public.object_projection
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_head_select
  ON public.object_projection_head
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_head_lock
  ON public.object_projection_head
  FOR UPDATE
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id)
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_unit_select
  ON public.object_projection_unit
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_transition_select
  ON public.object_projection_transition
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_projection_transition_insert
  ON public.object_projection_transition
  FOR INSERT
  TO sara_migration_admin
  WITH CHECK (public.app_current_tenant_id() = tenant_id);

CREATE POLICY semantic_payload_owner_object_ref_select
  ON public.object_ref
  FOR SELECT
  TO sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id);

-- Keep the active v2 writer fence identity, but make its record type and selected Unit lineage
-- independent of projection payload JSON so encrypted projections can pass the same canonical
-- decision and current-head checks. The exact tenant-context policies above let the non-bypass
-- definer retain its row-lock fence without gaining cross-tenant visibility.
CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v2()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  record_object_family TEXT;
  writer_stage TEXT;
  referenced_projection_id UUID;
  locked_projection_id UUID;
  selected_unit_ids JSONB;
BEGIN
  record_object_family := COALESCE(
    NULLIF(btrim(NEW.primary_entity_type), ''),
    NULLIF(btrim(NEW.record_type), '')
  );
  IF record_object_family IS NULL THEN
    RAISE EXCEPTION 'Knowledge record lacks a writer-control object family'
      USING ERRCODE = '23514';
  END IF;

  SELECT control_record.stage
    INTO writer_stage
  FROM public.atomic_unit_projection_writer_control AS control_record
  WHERE control_record.tenant_id = NEW.tenant_id
    AND control_record.object_family = record_object_family
  FOR SHARE OF control_record;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Projection writer control is not provisioned for tenant % object family %',
      NEW.tenant_id, record_object_family
      USING ERRCODE = '55000';
  END IF;

  IF NEW.metadata_json->>'projection_origin' IS DISTINCT FROM 'atomic_units' THEN
    IF writer_stage IN ('compatibility_primary', 'writer_freeze') THEN
      IF TG_OP = 'UPDATE'
        AND OLD.is_current IS TRUE
        AND NEW.is_current IS FALSE
        AND OLD.invalidated_at IS NULL
        AND NEW.invalidated_at IS NOT NULL
        AND (to_jsonb(NEW) - ARRAY['is_current', 'invalidated_at', 'updated_at'])
          IS NOT DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['is_current', 'invalidated_at', 'updated_at']) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Legacy Knowledge generation is frozen for tenant % object family %',
        NEW.tenant_id, record_object_family
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.is_current IS NOT TRUE OR NEW.invalidated_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.metadata_json->>'included_unit_ids' IS NULL THEN
    RAISE EXCEPTION 'Atomic compatibility record lacks selected-unit lineage'
      USING ERRCODE = '23514';
  END IF;

  BEGIN
    referenced_projection_id := (NEW.metadata_json->>'object_projection_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Atomic compatibility record has an invalid projection reference'
      USING ERRCODE = '23514';
  END;

  SELECT projection_record.id
    INTO locked_projection_id
  FROM public.object_projection_head AS head_record
  JOIN public.object_projection AS projection_record
    ON projection_record.tenant_id = head_record.tenant_id
   AND projection_record.workspace_key = head_record.workspace_key
   AND projection_record.id = head_record.current_projection_id
  JOIN public.object_ref AS target_ref
    ON target_ref.tenant_id = head_record.tenant_id
   AND target_ref.id = head_record.object_ref_id
  JOIN public.atomic_unit_projection_writer_control AS control_record
    ON control_record.tenant_id = head_record.tenant_id
   AND control_record.object_family = target_ref.object_type
  WHERE head_record.tenant_id = NEW.tenant_id
    AND head_record.exposure_state = 'current'
    AND projection_record.id = referenced_projection_id
    AND projection_record.projection_type = 'knowledge_compatibility'
    AND projection_record.record_type = NEW.record_type
    AND target_ref.object_type = NEW.primary_entity_type
    AND target_ref.object_id::text = NEW.primary_entity_id
    AND control_record.stage IN ('compatibility_primary', 'writer_freeze')
    AND control_record.decision_id = projection_record.writer_decision_id
    AND control_record.decision_revision = projection_record.writer_decision_revision
    AND NEW.metadata_json->>'writer_decision_id' = control_record.decision_id::text
    AND NEW.metadata_json->>'writer_decision_revision' = control_record.decision_revision
  FOR SHARE OF head_record;

  IF locked_projection_id IS NULL THEN
    RAISE EXCEPTION 'Atomic compatibility writer lost its current head or decision fence'
      USING ERRCODE = '40001';
  END IF;

  SELECT COALESCE(
      jsonb_agg(to_jsonb(lineage_record.unit_id::text)
        ORDER BY lineage_record.unit_id::text),
      '[]'::jsonb
    )
    INTO selected_unit_ids
  FROM public.object_projection_unit AS lineage_record
  WHERE lineage_record.tenant_id = NEW.tenant_id
    AND lineage_record.projection_id = referenced_projection_id;

  IF selected_unit_ids IS DISTINCT FROM NEW.metadata_json->'included_unit_ids' THEN
    RAISE EXCEPTION 'Atomic compatibility record does not match selected projection units'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_compatibility_record_fence_v2() FROM PUBLIC;

COMMENT ON FUNCTION public.atomic_unit_compatibility_record_fence_v2() IS
  'SARA AU6 writer-freeze enforcement identity v2; structural projection lineage only.';
