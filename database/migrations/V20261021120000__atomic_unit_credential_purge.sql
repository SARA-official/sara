SET lock_timeout = '2s';

-- A custom setting is caller-controlled.  The transaction-bound guard is the unforgeable proof
-- that the admin-only purge function, rather than an ordinary sara_app UPDATE, is active.
CREATE TABLE public.atomic_unit_credential_purge_guard (
  backend_pid integer NOT NULL,
  transaction_id bigint NOT NULL,
  tenant_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (backend_pid, transaction_id, tenant_id, operation_id)
);
ALTER TABLE public.atomic_unit_credential_purge_guard OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_credential_purge_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_credential_purge_guard FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.atomic_unit_credential_purge_guard FROM PUBLIC;
CREATE POLICY atomic_unit_credential_purge_guard_owner_v1
  ON public.atomic_unit_credential_purge_guard TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id()
    AND operation_id::text=current_setting('app.credential_purge_operation',true))
  WITH CHECK (tenant_id=public.app_current_tenant_id()
    AND operation_id::text=current_setting('app.credential_purge_operation',true));

-- K0 is the deliberately narrow exception to immutable derived knowledge: credentials must be
-- physically removed while the source mail remains unchanged.  The exception is usable only from
-- the guarded SECURITY DEFINER operation below; ordinary projection history stays immutable.
CREATE OR REPLACE FUNCTION public.object_projection_reject_mutation_v1() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF TG_OP = 'DELETE'
    AND NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
    AND TG_TABLE_SCHEMA = 'public'
    AND TG_TABLE_NAME = 'object_projection'
    AND current_setting('app.credential_purge_operation', true) ~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.app_current_tenant_id() = OLD.tenant_id
    AND (CASE WHEN current_user = 'sara_migration_admin' THEN EXISTS (
      SELECT 1 FROM public.atomic_unit_credential_purge_guard AS purge_guard
      WHERE purge_guard.backend_pid=pg_backend_pid()
        AND purge_guard.transaction_id=txid_current()
        AND purge_guard.tenant_id=OLD.tenant_id
        AND purge_guard.operation_id::text=current_setting('app.credential_purge_operation',true)
    ) ELSE false END)
    AND NEW.content_schema = 'sara.credential-purge.redacted.v1'
    AND NEW.content_json = '{"schema":"sara.credential-purge.redacted.v1","status":"stale"}'::jsonb
    AND NEW.content_ciphertext IS NULL AND NEW.content_nonce IS NULL
    AND NEW.content_tag IS NULL AND NEW.content_key_version IS NULL
    AND NEW.sensitivity = 'internal'
    AND NEW.coverage_json='{}'::jsonb AND NEW.omissions_json='{}'::jsonb
    AND NEW.contradictions_json='[]'::jsonb AND NEW.staleness_json='{}'::jsonb
    AND NEW.source_lineage_json='[]'::jsonb
    AND (to_jsonb(NEW) - ARRAY['content_schema','content_json','content_ciphertext','content_nonce',
      'content_tag','content_key_version','sensitivity','coverage_json','omissions_json',
      'contradictions_json','staleness_json','source_lineage_json']) IS NOT DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['content_schema','content_json','content_ciphertext','content_nonce',
      'content_tag','content_key_version','sensitivity','coverage_json','omissions_json',
      'contradictions_json','staleness_json','source_lineage_json']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Object projection history is immutable' USING ERRCODE = '42501';
END;
$$;

-- Candidate rows remain immutable for every ordinary writer.  K0 may replace only the fields
-- which can carry a credential, while every identity, provenance, hash and lifecycle field stays
-- byte-for-byte unchanged.
CREATE OR REPLACE FUNCTION public.atomic_unit_fence_candidate_status_v1() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND current_setting('app.credential_purge_operation', true) ~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.app_current_tenant_id() = OLD.tenant_id
    AND (CASE WHEN current_user = 'sara_migration_admin' THEN EXISTS (
      SELECT 1 FROM public.atomic_unit_credential_purge_guard AS purge_guard
      WHERE purge_guard.backend_pid=pg_backend_pid()
        AND purge_guard.transaction_id=txid_current()
        AND purge_guard.tenant_id=OLD.tenant_id
        AND purge_guard.operation_id::text=current_setting('app.credential_purge_operation',true)
    ) ELSE false END)
    AND NEW.value_type = 'string'
    AND NEW.value_json = '{"type":"string","value":"Zugangsdaten entfernt"}'::jsonb
    AND NEW.value_ciphertext IS NULL AND NEW.value_nonce IS NULL AND NEW.value_tag IS NULL
    AND NEW.value_key_version IS NULL AND NEW.value_object_ref_id IS NULL
    AND NEW.qualifier_schema_version = 1
    AND NEW.qualifiers_json = '{"schema_id":"empty.v1","schema_version":1,"fields":{}}'::jsonb
    AND NEW.qualifiers_ciphertext IS NULL AND NEW.qualifiers_nonce IS NULL
    AND NEW.qualifiers_tag IS NULL AND NEW.qualifiers_key_version IS NULL
    AND NEW.limitations_json = '{}'::jsonb AND NEW.inherited_policy_json = '{}'::jsonb
    AND NEW.sensitivity = 'internal'
    AND (to_jsonb(NEW) - ARRAY[
      'value_type','value_json','value_ciphertext','value_nonce','value_tag','value_key_version',
      'value_object_ref_id','qualifier_schema_version','qualifiers_json','qualifiers_ciphertext',
      'qualifiers_nonce','qualifiers_tag','qualifiers_key_version','limitations_json',
      'inherited_policy_json','sensitivity'
    ]) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY[
      'value_type','value_json','value_ciphertext','value_nonce','value_tag','value_key_version',
      'value_object_ref_id','qualifier_schema_version','qualifiers_json','qualifiers_ciphertext',
      'qualifiers_nonce','qualifiers_tag','qualifiers_key_version','limitations_json',
      'inherited_policy_json','sensitivity'
    ]) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.status_version <> 0
       OR NEW.decided_at IS NOT NULL OR NEW.decision_operation_id IS NOT NULL
       OR NEW.sealed_at IS NOT NULL
       OR NEW.intake_transaction_id <> txid_current() THEN
      RAISE EXCEPTION 'Atomic Unit candidates must be inserted pending and unfenced'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.sealed_at IS NULL AND NEW.sealed_at IS NOT NULL THEN
    IF OLD.intake_transaction_id <> txid_current()
       OR NEW.sealed_at <> transaction_timestamp() THEN
      RAISE EXCEPTION 'Atomic Unit candidates must be sealed in their intake transaction'
        USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - 'sealed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'sealed_at') THEN
      RAISE EXCEPTION 'Atomic Unit candidate sealing cannot mutate payload or lifecycle'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - ARRAY[
        'status', 'status_version', 'decided_at', 'decision_reason', 'decision_operation_id'
      ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
        'status', 'status_version', 'decided_at', 'decision_reason', 'decision_operation_id'
      ]) THEN
    RAISE EXCEPTION 'Atomic Unit candidate payload and provenance are immutable'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status_version <> OLD.status_version + 1 THEN
    RAISE EXCEPTION 'Atomic Unit candidate status fence mismatch' USING ERRCODE = '40001';
  END IF;
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN (
      'needs_review', 'accepted', 'rejected', 'abstained', 'expired', 'superseded'
    )) OR (OLD.status = 'needs_review' AND NEW.status IN (
      'accepted', 'rejected', 'abstained', 'expired', 'superseded'
    ))
  ) THEN
    RAISE EXCEPTION 'Illegal Atomic Unit candidate state transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- The legacy compatibility row has its own writer-freeze trigger.  Preserve that fence and admit
-- only the exact K0 payload erasure shape under the same operation guard.
CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v2()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  record_object_family TEXT;
  writer_stage TEXT;
  referenced_projection_id UUID;
  locked_projection_id UUID;
  selected_unit_ids JSONB;
BEGIN
  IF TG_OP = 'UPDATE'
    AND current_setting('app.credential_purge_operation', true) ~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.app_current_tenant_id() = OLD.tenant_id
    AND (CASE WHEN current_user = 'sara_migration_admin' THEN EXISTS (
      SELECT 1 FROM public.atomic_unit_credential_purge_guard AS purge_guard
      WHERE purge_guard.backend_pid=pg_backend_pid()
        AND purge_guard.transaction_id=txid_current()
        AND purge_guard.tenant_id=OLD.tenant_id
        AND purge_guard.operation_id::text=current_setting('app.credential_purge_operation',true)
    ) ELSE false END)
    AND NEW.title IS NULL AND NEW.summary_short IS NULL AND NEW.summary_long IS NULL
    AND NEW.status_text IS NULL AND NEW.facts_json = '[]'::jsonb
    AND NEW.decisions_json = '[]'::jsonb AND NEW.action_items_json = '[]'::jsonb
    AND NEW.risks_json = '[]'::jsonb AND NEW.opportunities_json = '[]'::jsonb
    AND NEW.entity_refs_json = '[]'::jsonb AND NEW.metadata_json = '{}'::jsonb
    AND NEW.is_current IS FALSE AND NEW.invalidated_at IS NOT NULL
    AND (to_jsonb(NEW) - ARRAY[
      'title','summary_short','summary_long','status_text','facts_json','decisions_json',
      'action_items_json','risks_json','opportunities_json','entity_refs_json','metadata_json',
      'is_current','invalidated_at','updated_at','historical_search_vector'
    ]) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY[
      'title','summary_short','summary_long','status_text','facts_json','decisions_json',
      'action_items_json','risks_json','opportunities_json','entity_refs_json','metadata_json',
      'is_current','invalidated_at','updated_at','historical_search_vector'
    ]) THEN
    RETURN NEW;
  END IF;

  -- This trigger is SECURITY DEFINER for its canonical writer-control reads.  A sara_app caller
  -- can set custom GUCs, so an exact redaction-shaped UPDATE without the transaction guard must
  -- fail here instead of falling through to the ordinary legacy-writer branch.
  IF TG_OP = 'UPDATE'
    AND current_setting('app.credential_purge_operation', true) ~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND NEW.title IS NULL AND NEW.summary_short IS NULL AND NEW.summary_long IS NULL
    AND NEW.status_text IS NULL AND NEW.facts_json = '[]'::jsonb
    AND NEW.decisions_json = '[]'::jsonb AND NEW.action_items_json = '[]'::jsonb
    AND NEW.risks_json = '[]'::jsonb AND NEW.opportunities_json = '[]'::jsonb
    AND NEW.entity_refs_json = '[]'::jsonb AND NEW.metadata_json = '{}'::jsonb
    AND NEW.is_current IS FALSE AND NEW.invalidated_at IS NOT NULL THEN
    RAISE EXCEPTION 'Credential purge transaction guard is absent' USING ERRCODE = '42501';
  END IF;

  record_object_family := COALESCE(
    NULLIF(btrim(NEW.primary_entity_type), ''), NULLIF(btrim(NEW.record_type), '')
  );
  IF record_object_family IS NULL THEN
    RAISE EXCEPTION 'Knowledge record lacks a writer-control object family' USING ERRCODE = '23514';
  END IF;
  SELECT control_record.stage INTO writer_stage
  FROM public.atomic_unit_projection_writer_control AS control_record
  WHERE control_record.tenant_id = NEW.tenant_id
    AND control_record.object_family = record_object_family
  FOR SHARE OF control_record;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Projection writer control is not provisioned for tenant % object family %',
      NEW.tenant_id, record_object_family USING ERRCODE = '55000';
  END IF;
  IF NEW.metadata_json->>'projection_origin' IS DISTINCT FROM 'atomic_units' THEN
    IF writer_stage IN ('compatibility_primary', 'writer_freeze') THEN
      IF TG_OP = 'UPDATE'
        AND OLD.is_current IS TRUE AND NEW.is_current IS FALSE
        AND OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL
        AND (to_jsonb(NEW) - ARRAY['is_current','invalidated_at','updated_at','historical_search_vector'])
          IS NOT DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['is_current','invalidated_at','updated_at','historical_search_vector']) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Legacy Knowledge generation is frozen for tenant % object family %',
        NEW.tenant_id, record_object_family USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.is_current IS NOT TRUE OR NEW.invalidated_at IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.metadata_json->>'included_unit_ids' IS NULL THEN
    RAISE EXCEPTION 'Atomic compatibility record lacks selected-unit lineage' USING ERRCODE = '23514';
  END IF;
  BEGIN
    referenced_projection_id := (NEW.metadata_json->>'object_projection_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Atomic compatibility record has an invalid projection reference' USING ERRCODE = '23514';
  END;
  SELECT projection_record.id INTO locked_projection_id
  FROM public.object_projection_head AS head_record
  JOIN public.object_projection AS projection_record
    ON projection_record.tenant_id = head_record.tenant_id
   AND projection_record.workspace_key = head_record.workspace_key
   AND projection_record.id = head_record.current_projection_id
  JOIN public.object_ref AS target_ref
    ON target_ref.tenant_id = head_record.tenant_id AND target_ref.id = head_record.object_ref_id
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
  SELECT COALESCE(jsonb_agg(to_jsonb(lineage_record.unit_id::text)
      ORDER BY lineage_record.unit_id::text), '[]'::jsonb) INTO selected_unit_ids
  FROM public.object_projection_unit AS lineage_record
  WHERE lineage_record.tenant_id = NEW.tenant_id
    AND lineage_record.projection_id = referenced_projection_id;
  IF selected_unit_ids IS DISTINCT FROM NEW.metadata_json->'included_unit_ids' THEN
    RAISE EXCEPTION 'Atomic compatibility record does not match selected projection units'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

-- FORCE RLS also applies to the table owner.  These policies expose only the exact tenant while
-- the guarded K0 function is active; the migration-admin role is NOLOGIN/NOBYPASSRLS and ordinary
-- application roles receive no new table privilege.
CREATE POLICY email_message_k0_purge_select_v1 ON public.email_message
  FOR SELECT TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY user_roles_k0_authority_select_v1 ON public.user_roles
  FOR SELECT TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND user_id=public.app_current_user_id());
CREATE POLICY platform_admins_k0_authority_select_v1 ON public.platform_admins
  FOR SELECT TO sara_migration_admin
  USING (user_id=public.app_current_user_id());
CREATE POLICY atomic_unit_k0_purge_update_v1 ON public.atomic_unit
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY atomic_unit_evidence_k0_purge_update_v1 ON public.atomic_unit_evidence
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY atomic_unit_transition_k0_purge_select_v1 ON public.atomic_unit_transition
  FOR SELECT TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY atomic_unit_transition_k0_purge_insert_v1 ON public.atomic_unit_transition
  FOR INSERT TO sara_migration_admin
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY atomic_unit_candidate_evidence_k0_purge_update_v1 ON public.atomic_unit_candidate_evidence
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY atomic_unit_representation_binding_k0_purge_v1 ON public.atomic_unit_representation_binding
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY prepared_chunk_embedding_k0_purge_delete_v1 ON public.prepared_chunk_embedding
  FOR DELETE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY prepared_chunk_embedding_k0_purge_select_v1 ON public.prepared_chunk_embedding
  FOR SELECT TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY rag_chunk_k0_purge_v1 ON public.rag_chunk
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY object_projection_k0_purge_update_v1 ON public.object_projection
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY ai_knowledge_record_k0_purge_v1 ON public.ai_knowledge_record
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY ai_knowledge_evidence_k0_purge_v1 ON public.ai_knowledge_evidence
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY ai_knowledge_embedding_k0_purge_v1 ON public.ai_knowledge_embedding
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
CREATE POLICY ai_knowledge_embedding_batch_item_k0_purge_v1 ON public.ai_knowledge_embedding_batch_item
  TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND current_setting('app.credential_purge_operation',true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

CREATE OR REPLACE FUNCTION public.atomic_unit_purge_credentials_v1(
  target_tenant_id uuid,
  actor_user_id uuid,
  target_environment text,
  backup_receipt_digest text,
  backup_uploaded_at timestamptz,
  operation_id uuid,
  judged_hits jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  hit jsonb;
  hit_kind text;
  hit_id uuid;
  source_date date;
  pointer_text text;
  unit_record record;
  projection_record record;
  expected_count integer;
  actual_count integer;
  affected_units uuid[] := ARRAY[]::uuid[];
  affected_candidates uuid[] := ARRAY[]::uuid[];
  affected_chunks uuid[] := ARRAY[]::uuid[];
  affected_projections uuid[] := ARRAY[]::uuid[];
  affected_legacy uuid[] := ARRAY[]::uuid[];
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id
    OR public.app_current_user_id() IS DISTINCT FROM actor_user_id THEN
    RAISE EXCEPTION 'Credential purge authority denied' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_roles AS membership
      WHERE membership.tenant_id=target_tenant_id AND membership.user_id=actor_user_id
        AND membership.role='admin')
    AND NOT EXISTS (SELECT 1 FROM public.platform_admins AS platform_admin
      WHERE platform_admin.user_id=actor_user_id) THEN
    RAISE EXCEPTION 'Credential purge authority denied' USING ERRCODE = '42501';
  END IF;
  IF target_environment <> 'demo'
    OR backup_receipt_digest IS NULL OR backup_receipt_digest !~ '^[0-9a-fA-F]{64}$'
    OR backup_uploaded_at IS NULL OR backup_uploaded_at > transaction_timestamp()
    OR backup_uploaded_at < transaction_timestamp() - interval '24 hours' THEN
    RAISE EXCEPTION 'Credential purge backup upload receipt is absent or stale' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(judged_hits) <> 'array' OR jsonb_array_length(judged_hits) = 0
    OR jsonb_array_length(judged_hits) > 10000 THEN
    RAISE EXCEPTION 'Credential purge hit set is invalid' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('sara:k0:credential-purge:' || target_tenant_id::text, 0));
  PERFORM set_config('app.credential_purge_operation', operation_id::text, true);
  INSERT INTO public.atomic_unit_credential_purge_guard(
    backend_pid,transaction_id,tenant_id,operation_id,actor_user_id
  ) VALUES (pg_backend_pid(),txid_current(),target_tenant_id,operation_id,actor_user_id);

  FOR hit IN SELECT value FROM jsonb_array_elements(judged_hits)
  LOOP
    hit_kind := hit->>'kind';
    IF hit_kind NOT IN ('atomic_unit','atomic_unit_candidate','atomic_unit_evidence',
      'atomic_unit_candidate_evidence','rag_chunk','object_projection',
      'ai_knowledge_record','ai_knowledge_evidence','ai_knowledge_embedding',
      'ai_knowledge_embedding_batch_item')
      OR COALESCE(hit->>'id','') !~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Credential purge hit identity is invalid' USING ERRCODE = '22023';
    END IF;
    hit_id := (hit->>'id')::uuid;

    IF hit_kind = 'atomic_unit' THEN affected_units := array_append(affected_units, hit_id);
    ELSIF hit_kind = 'atomic_unit_candidate' THEN affected_candidates := array_append(affected_candidates, hit_id);
    ELSIF hit_kind = 'rag_chunk' THEN affected_chunks := array_append(affected_chunks, hit_id);
    ELSIF hit_kind = 'object_projection' THEN affected_projections := array_append(affected_projections, hit_id);
    ELSIF hit_kind = 'ai_knowledge_record' THEN affected_legacy := array_append(affected_legacy, hit_id);
    ELSIF hit_kind = 'atomic_unit_evidence' THEN
      SELECT unit_id INTO hit_id FROM public.atomic_unit_evidence
       WHERE tenant_id=target_tenant_id AND id=(hit->>'id')::uuid;
      IF hit_id IS NULL THEN RAISE EXCEPTION 'Credential purge evidence set is stale' USING ERRCODE='40001'; END IF;
      affected_units := array_append(affected_units, hit_id);
    ELSIF hit_kind = 'atomic_unit_candidate_evidence' THEN
      SELECT candidate_id INTO hit_id FROM public.atomic_unit_candidate_evidence
       WHERE tenant_id=target_tenant_id AND id=(hit->>'id')::uuid;
      IF hit_id IS NULL THEN RAISE EXCEPTION 'Credential purge candidate evidence set is stale' USING ERRCODE='40001'; END IF;
      affected_candidates := array_append(affected_candidates, hit_id);
    ELSIF hit_kind = 'ai_knowledge_evidence' THEN
      SELECT knowledge_record_id INTO hit_id FROM public.ai_knowledge_evidence
       WHERE tenant_id=target_tenant_id AND id=(hit->>'id')::uuid;
      IF hit_id IS NULL THEN RAISE EXCEPTION 'Credential purge legacy evidence set is stale' USING ERRCODE='40001'; END IF;
      affected_legacy := array_append(affected_legacy, hit_id);
    ELSIF hit_kind = 'ai_knowledge_embedding' THEN
      SELECT knowledge_record_id INTO hit_id FROM public.ai_knowledge_embedding
       WHERE tenant_id=target_tenant_id AND id=(hit->>'id')::uuid;
      IF hit_id IS NULL THEN RAISE EXCEPTION 'Credential purge legacy embedding set is stale' USING ERRCODE='40001'; END IF;
      affected_legacy := array_append(affected_legacy, hit_id);
    ELSIF hit_kind = 'ai_knowledge_embedding_batch_item' THEN
      SELECT knowledge_record_id INTO hit_id FROM public.ai_knowledge_embedding_batch_item
       WHERE tenant_id=target_tenant_id AND id=(hit->>'id')::uuid;
      IF hit_id IS NULL THEN RAISE EXCEPTION 'Credential purge legacy batch set is stale' USING ERRCODE='40001'; END IF;
      affected_legacy := array_append(affected_legacy, hit_id);
    END IF;

  END LOOP;

  SELECT COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[]) INTO affected_units FROM unnest(affected_units) id;
  SELECT COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[]) INTO affected_candidates FROM unnest(affected_candidates) id;
  SELECT COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[]) INTO affected_chunks FROM unnest(affected_chunks) id;
  SELECT COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[]) INTO affected_projections FROM unnest(affected_projections) id;
  SELECT COALESCE(array_agg(DISTINCT id), ARRAY[]::uuid[]) INTO affected_legacy FROM unnest(affected_legacy) id;

  -- A pointer may claim a source mail only when the canonical scope really is an email with a
  -- dated row. Fail the whole transaction before erasing anything when a judged unit cannot meet
  -- that owner contract.
  expected_count := cardinality(affected_units);
  SELECT count(*) INTO actual_count
  FROM public.atomic_unit u
  JOIN public.object_ref ref ON ref.tenant_id=u.tenant_id
    AND ref.id=u.primary_scope_object_ref_id AND ref.object_type='email_message'
  JOIN public.email_message em ON em.tenant_id=ref.tenant_id AND em.id=ref.object_id
  WHERE u.tenant_id=target_tenant_id AND u.id=ANY(affected_units)
    AND COALESCE(em.sent_at,em.received_at,em.ingested_at) IS NOT NULL;
  IF actual_count <> expected_count THEN
    RAISE EXCEPTION 'Credential purge source is not a dated email' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO actual_count FROM public.atomic_unit_candidate
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_candidates);
  IF actual_count <> cardinality(affected_candidates) THEN
    RAISE EXCEPTION 'Credential purge candidate set is stale' USING ERRCODE = '40001';
  END IF;
  SELECT count(*) INTO actual_count FROM public.rag_chunk
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_chunks);
  IF actual_count <> cardinality(affected_chunks) THEN
    RAISE EXCEPTION 'Credential purge chunk set is stale' USING ERRCODE = '40001';
  END IF;
  SELECT count(*) INTO actual_count FROM public.object_projection
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_projections);
  IF actual_count <> cardinality(affected_projections) THEN
    RAISE EXCEPTION 'Credential purge projection set is stale' USING ERRCODE = '40001';
  END IF;
  SELECT count(*) INTO actual_count FROM public.ai_knowledge_record
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_legacy);
  IF actual_count <> cardinality(affected_legacy) THEN
    RAISE EXCEPTION 'Credential purge legacy set is stale' USING ERRCODE = '40001';
  END IF;

  -- A credential may live only in an evidence locator. Scrub its owning unit too, so the
  -- source-mail pointer and exact history exist even when the unit value itself was already safe.
  FOR unit_record IN
    SELECT u.*, COALESCE(em.sent_at,em.received_at,em.ingested_at)::date AS mail_date
    FROM public.atomic_unit u
    JOIN public.object_ref ref ON ref.tenant_id=u.tenant_id AND ref.id=u.primary_scope_object_ref_id
    JOIN public.email_message em ON ref.object_type='email_message'
      AND em.tenant_id=ref.tenant_id AND em.id=ref.object_id
    WHERE u.tenant_id=target_tenant_id AND u.id=ANY(affected_units)
    ORDER BY u.id FOR UPDATE OF u
  LOOP
    pointer_text := 'die Zugangsdaten zu diesem Dienst stehen in der Mail vom ' ||
      to_char(unit_record.mail_date,'YYYY-MM-DD');
    UPDATE public.atomic_unit SET value_type='string',value_json=jsonb_build_object('type','string','value',pointer_text),
      value_ciphertext=NULL,value_nonce=NULL,value_tag=NULL,value_key_version=NULL,value_object_ref_id=NULL,
      qualifier_schema_version=1,qualifiers_json='{"schema_id":"empty.v1","schema_version":1,"fields":{}}'::jsonb,
      qualifiers_ciphertext=NULL,qualifiers_nonce=NULL,qualifiers_tag=NULL,qualifiers_key_version=NULL,sensitivity='internal'
      WHERE tenant_id=target_tenant_id AND id=unit_record.id;
    UPDATE public.atomic_unit_evidence SET locator_type='whole_object',locator_json='{"type":"whole_object"}'::jsonb,
      locator_ciphertext=NULL,locator_nonce=NULL,locator_tag=NULL,locator_key_version=NULL,
      policy_snapshot_json='{}'::jsonb,sensitivity='internal'
      WHERE tenant_id=target_tenant_id AND unit_id=unit_record.id;
    INSERT INTO public.atomic_unit_transition(tenant_id,workspace_key,unit_id,unit_sequence,previous_state,next_state,
      transition_type,reason_code,actor_type,transition_operation_id,effective_at)
    SELECT target_tenant_id,unit_record.workspace_key,unit_record.id,
      (SELECT COALESCE(max(t.unit_sequence),0)+1 FROM public.atomic_unit_transition t WHERE t.tenant_id=target_tenant_id
        AND t.workspace_key=unit_record.workspace_key AND t.unit_id=unit_record.id),latest.next_state,latest.next_state,
      'reassessed','Zugangsdaten entfernt am '||to_char(transaction_timestamp(),'YYYY-MM-DD'),'human_user',operation_id,transaction_timestamp()
    FROM LATERAL (SELECT next_state FROM public.atomic_unit_transition WHERE tenant_id=target_tenant_id
      AND workspace_key=unit_record.workspace_key AND unit_id=unit_record.id ORDER BY unit_sequence DESC LIMIT 1) latest
    ON CONFLICT (tenant_id,workspace_key,unit_id,transition_type,transition_operation_id) DO NOTHING;
    PERFORM public.object_projection_invalidate_unit_v1(target_tenant_id,unit_record.workspace_key,unit_record.id,
      unit_record.subject_object_ref_id,unit_record.primary_scope_object_ref_id,operation_id);
  END LOOP;

  UPDATE public.atomic_unit_candidate SET value_type='string',
    value_json=jsonb_build_object('type','string','value','Zugangsdaten entfernt'),
    value_ciphertext=NULL,value_nonce=NULL,value_tag=NULL,value_key_version=NULL,value_object_ref_id=NULL,
    qualifier_schema_version=1,
    qualifiers_json='{"schema_id":"empty.v1","schema_version":1,"fields":{}}'::jsonb,
    qualifiers_ciphertext=NULL,qualifiers_nonce=NULL,qualifiers_tag=NULL,qualifiers_key_version=NULL,sensitivity='internal'
    ,limitations_json='{}'::jsonb,inherited_policy_json='{}'::jsonb
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_candidates);
  UPDATE public.atomic_unit_candidate_evidence SET locator_type='whole_object',locator_json='{"type":"whole_object"}'::jsonb,
    locator_ciphertext=NULL,locator_nonce=NULL,locator_tag=NULL,locator_key_version=NULL,
    policy_snapshot_json='{}'::jsonb,sensitivity='internal'
    WHERE tenant_id=target_tenant_id AND candidate_id=ANY(affected_candidates);

  -- Derived copies are erased even when the model identified only their owning unit/legacy row.
  SELECT COALESCE(array_agg(DISTINCT chunk_id),ARRAY[]::uuid[]) INTO affected_chunks FROM (
    SELECT unnest(affected_chunks) chunk_id UNION
    SELECT b.artifact_rag_chunk_id FROM public.atomic_unit_representation_binding b
      WHERE b.tenant_id=target_tenant_id AND b.owner_atomic_unit_id=ANY(affected_units)
        AND b.artifact_rag_chunk_id IS NOT NULL UNION
    SELECT c.id FROM public.rag_chunk c
      WHERE c.tenant_id=target_tenant_id AND c.owner_atomic_unit_id=ANY(affected_units)
  ) chunks;
  DELETE FROM public.prepared_chunk_embedding WHERE tenant_id=target_tenant_id AND rag_chunk_id=ANY(affected_chunks);
  DELETE FROM public.atomic_unit_representation_binding
    WHERE tenant_id=target_tenant_id
      AND (owner_atomic_unit_id=ANY(affected_units) OR artifact_rag_chunk_id=ANY(affected_chunks));
  UPDATE public.rag_chunk SET chunk_text='[Zugangsdaten entfernt]',metadata_json='{}'::jsonb,is_current=false,
    invalidated_at=COALESCE(invalidated_at,transaction_timestamp()),updated_at=transaction_timestamp()
    WHERE tenant_id=target_tenant_id AND (id=ANY(affected_chunks) OR owner_atomic_unit_id=ANY(affected_units));

  SELECT COALESCE(array_agg(DISTINCT projection_id),ARRAY[]::uuid[]) INTO affected_projections
    FROM (SELECT unnest(affected_projections) projection_id UNION
          SELECT projection_id FROM public.object_projection_unit
           WHERE tenant_id=target_tenant_id AND unit_id=ANY(affected_units)) p;
  FOR projection_record IN SELECT id FROM public.object_projection
    WHERE tenant_id=target_tenant_id AND id=ANY(affected_projections) FOR UPDATE
  LOOP
    UPDATE public.object_projection SET content_schema='sara.credential-purge.redacted.v1',
      content_json='{"schema":"sara.credential-purge.redacted.v1","status":"stale"}'::jsonb,
      content_ciphertext=NULL,content_nonce=NULL,content_tag=NULL,content_key_version=NULL,sensitivity='internal',
      coverage_json='{}'::jsonb,omissions_json='{}'::jsonb,contradictions_json='[]'::jsonb,
      staleness_json='{}'::jsonb,source_lineage_json='[]'::jsonb
      WHERE id=projection_record.id;
    INSERT INTO public.object_projection_transition(tenant_id,workspace_key,object_ref_id,projection_type,language,
      head_key_hash,prior_projection_id,new_projection_id,prior_exposure_state,new_exposure_state,
      expected_head_version,resulting_head_version,reason_code,source_operation_id,writer_decision_id,
      writer_decision_revision,selection_revision)
    SELECT h.tenant_id,h.workspace_key,h.object_ref_id,h.projection_type,h.language,h.head_key_hash,
      h.current_projection_id,NULL,h.exposure_state,'stale',h.head_version,h.head_version+1,
      'credential_payload_purged',operation_id,h.writer_decision_id,h.writer_decision_revision,h.selection_revision
    FROM public.object_projection_head h WHERE h.tenant_id=target_tenant_id
      AND h.current_projection_id=projection_record.id
    ON CONFLICT (tenant_id,workspace_key,head_key_hash,source_operation_id) DO NOTHING;
    UPDATE public.object_projection_head SET current_projection_id=NULL,exposure_state='stale',head_version=head_version+1,
      winning_operation_id=operation_id,updated_at=transaction_timestamp()
      WHERE tenant_id=target_tenant_id AND current_projection_id=projection_record.id;
  END LOOP;

  -- The read-only classifier scans every legacy record independently.  Do not cross the
  -- separately owned promotion-link table here: a legacy copy is purged only when its own payload
  -- or evidence was judged, preserving the migration-role ownership boundary.
  SELECT COALESCE(array_agg(DISTINCT legacy_id),ARRAY[]::uuid[]) INTO affected_legacy
    FROM unnest(affected_legacy) legacy_id;
  DELETE FROM public.ai_knowledge_evidence WHERE tenant_id=target_tenant_id AND knowledge_record_id=ANY(affected_legacy);
  DELETE FROM public.ai_knowledge_embedding WHERE tenant_id=target_tenant_id AND knowledge_record_id=ANY(affected_legacy);
  DELETE FROM public.ai_knowledge_embedding_batch_item WHERE tenant_id=target_tenant_id AND knowledge_record_id=ANY(affected_legacy);
  UPDATE public.ai_knowledge_record SET title=NULL,summary_short=NULL,summary_long=NULL,status_text=NULL,
    facts_json='[]',decisions_json='[]',action_items_json='[]',risks_json='[]',opportunities_json='[]',
    entity_refs_json='[]',metadata_json='{}',is_current=false,invalidated_at=COALESCE(invalidated_at,transaction_timestamp()),
    updated_at=transaction_timestamp() WHERE tenant_id=target_tenant_id AND id=ANY(affected_legacy);

  DELETE FROM public.atomic_unit_credential_purge_guard AS purge_guard
    WHERE purge_guard.backend_pid=pg_backend_pid() AND purge_guard.transaction_id=txid_current()
      AND purge_guard.tenant_id=target_tenant_id
      AND purge_guard.operation_id=atomic_unit_purge_credentials_v1.operation_id;

  RETURN jsonb_build_object('schema','sara.atomic-unit-credential-purge.v1','operation_id',operation_id,
    'tenant_id',target_tenant_id,'unit_ids',to_jsonb(affected_units),'candidate_ids',to_jsonb(affected_candidates),
    'rag_chunk_ids',to_jsonb(affected_chunks),'projection_ids',to_jsonb(affected_projections),
    'legacy_record_ids',to_jsonb(affected_legacy),'credential_values_in_report',false);
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_purge_credentials_v1(uuid,uuid,text,text,timestamptz,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_purge_credentials_v1(uuid,uuid,text,text,timestamptz,uuid,jsonb) TO sara_app;

RESET lock_timeout;
