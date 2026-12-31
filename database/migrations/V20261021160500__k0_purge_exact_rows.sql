SET lock_timeout = '2s';

-- Replace the K0 purge body without changing its callable contract. Every judged kind keeps its
-- own exact ID set: payload mutation never expands from a child hit to its parent or siblings.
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
  pointer_text text;
  unit_record record;
  projection_record record;
  projection_head_record record;
  actual_count integer;
  transition_count integer;
  invalidated_unit_projection_head_count integer := 0;
  invalidated_direct_projection_head_count integer := 0;
  unit_ids uuid[] := ARRAY[]::uuid[];
  candidate_ids uuid[] := ARRAY[]::uuid[];
  unit_evidence_ids uuid[] := ARRAY[]::uuid[];
  candidate_evidence_ids uuid[] := ARRAY[]::uuid[];
  chunk_ids uuid[] := ARRAY[]::uuid[];
  projection_ids uuid[] := ARRAY[]::uuid[];
  legacy_record_ids uuid[] := ARRAY[]::uuid[];
  legacy_evidence_ids uuid[] := ARRAY[]::uuid[];
  legacy_embedding_ids uuid[] := ARRAY[]::uuid[];
  legacy_batch_item_ids uuid[] := ARRAY[]::uuid[];
  deleted_binding_ids uuid[] := ARRAY[]::uuid[];
  deleted_prepared_embedding_ids uuid[] := ARRAY[]::uuid[];
  invalidated_direct_projection_head_ids uuid[] := ARRAY[]::uuid[];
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
  IF judged_hits IS NULL OR jsonb_typeof(judged_hits) <> 'array'
    OR jsonb_array_length(judged_hits) = 0 OR jsonb_array_length(judged_hits) > 10000 THEN
    RAISE EXCEPTION 'Credential purge hit set is invalid' USING ERRCODE = '22023';
  END IF;

  FOR hit IN SELECT value FROM jsonb_array_elements(judged_hits)
  LOOP
    hit_kind := hit->>'kind';
    IF hit_kind IS NULL OR hit_kind NOT IN (
      'atomic_unit','atomic_unit_candidate','atomic_unit_evidence',
      'atomic_unit_candidate_evidence','rag_chunk','object_projection',
      'ai_knowledge_record','ai_knowledge_evidence','ai_knowledge_embedding',
      'ai_knowledge_embedding_batch_item'
    ) OR COALESCE(hit->>'id','') !~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Credential purge hit identity is invalid' USING ERRCODE = '22023';
    END IF;
    hit_id := (hit->>'id')::uuid;

    CASE hit_kind
      WHEN 'atomic_unit' THEN unit_ids := array_append(unit_ids,hit_id);
      WHEN 'atomic_unit_candidate' THEN candidate_ids := array_append(candidate_ids,hit_id);
      WHEN 'atomic_unit_evidence' THEN unit_evidence_ids := array_append(unit_evidence_ids,hit_id);
      WHEN 'atomic_unit_candidate_evidence' THEN
        candidate_evidence_ids := array_append(candidate_evidence_ids,hit_id);
      WHEN 'rag_chunk' THEN chunk_ids := array_append(chunk_ids,hit_id);
      WHEN 'object_projection' THEN projection_ids := array_append(projection_ids,hit_id);
      WHEN 'ai_knowledge_record' THEN legacy_record_ids := array_append(legacy_record_ids,hit_id);
      WHEN 'ai_knowledge_evidence' THEN
        legacy_evidence_ids := array_append(legacy_evidence_ids,hit_id);
      WHEN 'ai_knowledge_embedding' THEN
        legacy_embedding_ids := array_append(legacy_embedding_ids,hit_id);
      WHEN 'ai_knowledge_embedding_batch_item' THEN
        legacy_batch_item_ids := array_append(legacy_batch_item_ids,hit_id);
    END CASE;
  END LOOP;

  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO unit_ids FROM unnest(unit_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO candidate_ids FROM unnest(candidate_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO unit_evidence_ids FROM unnest(unit_evidence_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO candidate_evidence_ids FROM unnest(candidate_evidence_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO chunk_ids FROM unnest(chunk_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO projection_ids FROM unnest(projection_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO legacy_record_ids FROM unnest(legacy_record_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO legacy_evidence_ids FROM unnest(legacy_evidence_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO legacy_embedding_ids FROM unnest(legacy_embedding_ids) AS exact_ids(exact_id);
  SELECT COALESCE(array_agg(DISTINCT exact_id ORDER BY exact_id),ARRAY[]::uuid[])
    INTO legacy_batch_item_ids FROM unnest(legacy_batch_item_ids) AS exact_ids(exact_id);

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'sara:k0:credential-purge:' || target_tenant_id::text,0
  ));
  PERFORM set_config('app.credential_purge_operation',operation_id::text,true);
  INSERT INTO public.atomic_unit_credential_purge_guard(
    backend_pid,transaction_id,tenant_id,operation_id,actor_user_id
  ) VALUES (pg_backend_pid(),txid_current(),target_tenant_id,operation_id,actor_user_id);

  -- Lock and count each exact kind before the first payload mutation. Any missing row aborts the
  -- whole transaction; child IDs never become parent IDs during this check.
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.atomic_unit AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(unit_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(unit_ids) THEN
    RAISE EXCEPTION 'Credential purge unit set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.atomic_unit_candidate AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(candidate_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(candidate_ids) THEN
    RAISE EXCEPTION 'Credential purge candidate set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.atomic_unit_evidence AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(unit_evidence_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(unit_evidence_ids) THEN
    RAISE EXCEPTION 'Credential purge evidence set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.atomic_unit_candidate_evidence AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(candidate_evidence_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(candidate_evidence_ids) THEN
    RAISE EXCEPTION 'Credential purge candidate evidence set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.rag_chunk AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(chunk_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(chunk_ids) THEN
    RAISE EXCEPTION 'Credential purge chunk set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.object_projection AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(projection_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(projection_ids) THEN
    RAISE EXCEPTION 'Credential purge projection set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.ai_knowledge_record AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(legacy_record_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(legacy_record_ids) THEN
    RAISE EXCEPTION 'Credential purge legacy record set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.ai_knowledge_evidence AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(legacy_evidence_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(legacy_evidence_ids) THEN
    RAISE EXCEPTION 'Credential purge legacy evidence set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.ai_knowledge_embedding AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(legacy_embedding_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(legacy_embedding_ids) THEN
    RAISE EXCEPTION 'Credential purge legacy embedding set is stale' USING ERRCODE='40001';
  END IF;
  SELECT count(*) INTO actual_count FROM (
    SELECT target_row.id FROM public.ai_knowledge_embedding_batch_item AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(legacy_batch_item_ids)
    ORDER BY target_row.id FOR UPDATE OF target_row
  ) AS exact_rows;
  IF actual_count <> cardinality(legacy_batch_item_ids) THEN
    RAISE EXCEPTION 'Credential purge legacy batch set is stale' USING ERRCODE='40001';
  END IF;

  SELECT count(*) INTO actual_count
  FROM public.atomic_unit AS unit_row
  JOIN public.object_ref AS source_ref ON source_ref.tenant_id=unit_row.tenant_id
    AND source_ref.id=unit_row.primary_scope_object_ref_id
    AND source_ref.object_type='email_message'
  JOIN public.email_message AS source_mail ON source_mail.tenant_id=source_ref.tenant_id
    AND source_mail.id=source_ref.object_id
  WHERE unit_row.tenant_id=target_tenant_id AND unit_row.id=ANY(unit_ids)
    AND COALESCE(source_mail.sent_at,source_mail.received_at,source_mail.ingested_at) IS NOT NULL;
  IF actual_count <> cardinality(unit_ids) THEN
    RAISE EXCEPTION 'Credential purge source is not a dated email' USING ERRCODE='22023';
  END IF;

  FOR unit_record IN
    SELECT unit_row.*,
      COALESCE(source_mail.sent_at,source_mail.received_at,source_mail.ingested_at)::date AS mail_date
    FROM public.atomic_unit AS unit_row
    JOIN public.object_ref AS source_ref ON source_ref.tenant_id=unit_row.tenant_id
      AND source_ref.id=unit_row.primary_scope_object_ref_id
    JOIN public.email_message AS source_mail ON source_ref.object_type='email_message'
      AND source_mail.tenant_id=source_ref.tenant_id AND source_mail.id=source_ref.object_id
    WHERE unit_row.tenant_id=target_tenant_id AND unit_row.id=ANY(unit_ids)
    ORDER BY unit_row.id
  LOOP
    pointer_text := 'die Zugangsdaten zu diesem Dienst stehen in der Mail vom ' ||
      to_char(unit_record.mail_date,'YYYY-MM-DD');
    UPDATE public.atomic_unit SET
      value_type='string',
      value_json=jsonb_build_object('type','string','value',pointer_text),
      value_ciphertext=NULL,value_nonce=NULL,value_tag=NULL,value_key_version=NULL,
      value_object_ref_id=NULL,qualifier_schema_version=1,
      qualifiers_json='{"schema_id":"empty.v1","schema_version":1,"fields":{}}'::jsonb,
      qualifiers_ciphertext=NULL,qualifiers_nonce=NULL,qualifiers_tag=NULL,
      qualifiers_key_version=NULL,sensitivity='internal'
    WHERE tenant_id=target_tenant_id AND id=unit_record.id;

    INSERT INTO public.atomic_unit_transition(
      tenant_id,workspace_key,unit_id,unit_sequence,previous_state,next_state,
      transition_type,reason_code,actor_type,transition_operation_id,effective_at
    )
    SELECT target_tenant_id,unit_record.workspace_key,unit_record.id,
      (SELECT COALESCE(max(existing_transition.unit_sequence),0)+1
       FROM public.atomic_unit_transition AS existing_transition
       WHERE existing_transition.tenant_id=target_tenant_id
         AND existing_transition.workspace_key=unit_record.workspace_key
         AND existing_transition.unit_id=unit_record.id),
      latest_transition.next_state,latest_transition.next_state,'reassessed',
      'Zugangsdaten entfernt am '||to_char(transaction_timestamp(),'YYYY-MM-DD'),
      'human_user',operation_id,transaction_timestamp()
    FROM LATERAL (
      SELECT existing_transition.next_state
      FROM public.atomic_unit_transition AS existing_transition
      WHERE existing_transition.tenant_id=target_tenant_id
        AND existing_transition.workspace_key=unit_record.workspace_key
        AND existing_transition.unit_id=unit_record.id
      ORDER BY existing_transition.unit_sequence DESC LIMIT 1
    ) AS latest_transition
    ON CONFLICT (tenant_id,workspace_key,unit_id,transition_type,transition_operation_id)
      DO NOTHING;

    invalidated_unit_projection_head_count := invalidated_unit_projection_head_count +
      public.object_projection_invalidate_unit_v1(
        target_tenant_id,unit_record.workspace_key,unit_record.id,
        unit_record.subject_object_ref_id,unit_record.primary_scope_object_ref_id,operation_id
      );
  END LOOP;
  SELECT count(*) INTO transition_count
  FROM public.atomic_unit_transition AS transition_row
  WHERE transition_row.tenant_id=target_tenant_id
    AND transition_row.unit_id=ANY(unit_ids)
    AND transition_row.transition_type='reassessed'
    AND transition_row.transition_operation_id=operation_id;
  IF transition_count <> cardinality(unit_ids) THEN
    RAISE EXCEPTION 'Credential purge unit history is stale' USING ERRCODE='40001';
  END IF;

  UPDATE public.atomic_unit_candidate SET
    value_type='string',value_json='{"type":"string","value":"Zugangsdaten entfernt"}'::jsonb,
    value_ciphertext=NULL,value_nonce=NULL,value_tag=NULL,value_key_version=NULL,
    value_object_ref_id=NULL,qualifier_schema_version=1,
    qualifiers_json='{"schema_id":"empty.v1","schema_version":1,"fields":{}}'::jsonb,
    qualifiers_ciphertext=NULL,qualifiers_nonce=NULL,qualifiers_tag=NULL,
    qualifiers_key_version=NULL,sensitivity='internal',limitations_json='{}'::jsonb,
    inherited_policy_json='{}'::jsonb
  WHERE tenant_id=target_tenant_id AND id=ANY(candidate_ids);

  UPDATE public.atomic_unit_evidence SET
    locator_type='whole_object',locator_json='{"type":"whole_object"}'::jsonb,
    locator_ciphertext=NULL,locator_nonce=NULL,locator_tag=NULL,locator_key_version=NULL,
    policy_snapshot_json='{}'::jsonb,sensitivity='internal'
  WHERE tenant_id=target_tenant_id AND id=ANY(unit_evidence_ids);

  UPDATE public.atomic_unit_candidate_evidence SET
    locator_type='whole_object',locator_json='{"type":"whole_object"}'::jsonb,
    locator_ciphertext=NULL,locator_nonce=NULL,locator_tag=NULL,locator_key_version=NULL,
    policy_snapshot_json='{}'::jsonb,sensitivity='internal'
  WHERE tenant_id=target_tenant_id AND id=ANY(candidate_evidence_ids);

  -- sparse_doc is generated from chunk_text, so this exact-row update clears both searchable
  -- payloads without attempting to assign the generated column.
  UPDATE public.rag_chunk SET
    chunk_text='[Zugangsdaten entfernt]',metadata_json='{}'::jsonb,is_current=false,
    invalidated_at=COALESCE(invalidated_at,transaction_timestamp()),
    updated_at=transaction_timestamp()
  WHERE tenant_id=target_tenant_id AND id=ANY(chunk_ids);

  WITH deleted_rows AS (
    DELETE FROM public.prepared_chunk_embedding
    WHERE tenant_id=target_tenant_id AND rag_chunk_id=ANY(chunk_ids)
    RETURNING id
  )
  SELECT COALESCE(array_agg(id ORDER BY id),ARRAY[]::uuid[])
    INTO deleted_prepared_embedding_ids FROM deleted_rows;
  WITH deleted_rows AS (
    DELETE FROM public.atomic_unit_representation_binding
    WHERE tenant_id=target_tenant_id
      AND (owner_atomic_unit_id=ANY(unit_ids) OR artifact_rag_chunk_id=ANY(chunk_ids))
    RETURNING id
  )
  SELECT COALESCE(array_agg(id ORDER BY id),ARRAY[]::uuid[])
    INTO deleted_binding_ids FROM deleted_rows;

  -- Redact only projection rows explicitly judged as hits. Unit-dependent heads are invalidated
  -- by object_projection_invalidate_unit_v1 above while their unlisted payload rows stay intact.
  FOR projection_record IN
    SELECT target_row.id FROM public.object_projection AS target_row
    WHERE target_row.tenant_id=target_tenant_id AND target_row.id=ANY(projection_ids)
    ORDER BY target_row.id
  LOOP
    UPDATE public.object_projection SET
      content_schema='sara.credential-purge.redacted.v1',
      content_json='{"schema":"sara.credential-purge.redacted.v1","status":"stale"}'::jsonb,
      content_ciphertext=NULL,content_nonce=NULL,content_tag=NULL,content_key_version=NULL,
      sensitivity='internal',coverage_json='{}'::jsonb,omissions_json='{}'::jsonb,
      contradictions_json='[]'::jsonb,staleness_json='{}'::jsonb,
      source_lineage_json='[]'::jsonb
    WHERE tenant_id=target_tenant_id AND id=projection_record.id;

    FOR projection_head_record IN
      SELECT head_row.* FROM public.object_projection_head AS head_row
      WHERE head_row.tenant_id=target_tenant_id
        AND head_row.current_projection_id=projection_record.id
      ORDER BY head_row.head_key_hash FOR UPDATE OF head_row
    LOOP
      INSERT INTO public.object_projection_transition(
        tenant_id,workspace_key,object_ref_id,projection_type,language,head_key_hash,
        prior_projection_id,new_projection_id,prior_exposure_state,new_exposure_state,
        expected_head_version,resulting_head_version,reason_code,source_operation_id,
        writer_decision_id,writer_decision_revision,selection_revision
      ) VALUES (
        projection_head_record.tenant_id,projection_head_record.workspace_key,
        projection_head_record.object_ref_id,projection_head_record.projection_type,
        projection_head_record.language,projection_head_record.head_key_hash,
        projection_head_record.current_projection_id,NULL,projection_head_record.exposure_state,
        'stale',projection_head_record.head_version,projection_head_record.head_version+1,
        'credential_payload_purged',operation_id,projection_head_record.writer_decision_id,
        projection_head_record.writer_decision_revision,projection_head_record.selection_revision
      );
      UPDATE public.object_projection_head SET
        current_projection_id=NULL,exposure_state='stale',
        head_version=projection_head_record.head_version+1,winning_operation_id=operation_id,
        updated_at=transaction_timestamp()
      WHERE id=projection_head_record.id
        AND head_version=projection_head_record.head_version;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Credential purge projection head fence is stale' USING ERRCODE='40001';
      END IF;
      invalidated_direct_projection_head_count := invalidated_direct_projection_head_count+1;
      invalidated_direct_projection_head_ids := array_append(
        invalidated_direct_projection_head_ids,projection_head_record.id
      );
    END LOOP;
  END LOOP;

  -- A direct legacy child hit clears that exact row only. Parent records and sibling evidence,
  -- embeddings, and batch items remain untouched unless their own IDs were judged.
  DELETE FROM public.ai_knowledge_evidence
  WHERE tenant_id=target_tenant_id AND id=ANY(legacy_evidence_ids);
  DELETE FROM public.ai_knowledge_embedding
  WHERE tenant_id=target_tenant_id AND id=ANY(legacy_embedding_ids);
  DELETE FROM public.ai_knowledge_embedding_batch_item
  WHERE tenant_id=target_tenant_id AND id=ANY(legacy_batch_item_ids);
  UPDATE public.ai_knowledge_record SET
    title=NULL,summary_short=NULL,summary_long=NULL,status_text=NULL,
    facts_json='[]',decisions_json='[]',action_items_json='[]',risks_json='[]',
    opportunities_json='[]',entity_refs_json='[]',metadata_json='{}',is_current=false,
    invalidated_at=COALESCE(invalidated_at,transaction_timestamp()),
    updated_at=transaction_timestamp()
  WHERE tenant_id=target_tenant_id AND id=ANY(legacy_record_ids);

  DELETE FROM public.atomic_unit_credential_purge_guard AS purge_guard
  WHERE purge_guard.backend_pid=pg_backend_pid()
    AND purge_guard.transaction_id=txid_current()
    AND purge_guard.tenant_id=target_tenant_id
    AND purge_guard.operation_id=atomic_unit_purge_credentials_v1.operation_id;

  RETURN jsonb_build_object(
    'schema','sara.atomic-unit-credential-purge.v1',
    'operation_id',operation_id,'tenant_id',target_tenant_id,
    'unit_ids',to_jsonb(unit_ids),'unit_count',cardinality(unit_ids),
    'candidate_ids',to_jsonb(candidate_ids),'candidate_count',cardinality(candidate_ids),
    'unit_evidence_ids',to_jsonb(unit_evidence_ids),
    'unit_evidence_count',cardinality(unit_evidence_ids),
    'candidate_evidence_ids',to_jsonb(candidate_evidence_ids),
    'candidate_evidence_count',cardinality(candidate_evidence_ids),
    'rag_chunk_ids',to_jsonb(chunk_ids),'rag_chunk_count',cardinality(chunk_ids),
    'projection_ids',to_jsonb(projection_ids),'projection_count',cardinality(projection_ids),
    'legacy_record_ids',to_jsonb(legacy_record_ids),
    'legacy_record_count',cardinality(legacy_record_ids),
    'legacy_evidence_ids',to_jsonb(legacy_evidence_ids),
    'legacy_evidence_count',cardinality(legacy_evidence_ids),
    'legacy_embedding_ids',to_jsonb(legacy_embedding_ids),
    'legacy_embedding_count',cardinality(legacy_embedding_ids),
    'legacy_batch_item_ids',to_jsonb(legacy_batch_item_ids),
    'legacy_batch_item_count',cardinality(legacy_batch_item_ids),
    'maintenance',jsonb_build_object(
      'unit_transition_count',transition_count,
      'unit_projection_head_invalidated_count',invalidated_unit_projection_head_count,
      'direct_projection_head_invalidated_ids',to_jsonb(invalidated_direct_projection_head_ids),
      'direct_projection_head_invalidated_count',invalidated_direct_projection_head_count,
      'representation_binding_deleted_ids',to_jsonb(deleted_binding_ids),
      'representation_binding_deleted_count',cardinality(deleted_binding_ids),
      'prepared_chunk_embedding_deleted_ids',to_jsonb(deleted_prepared_embedding_ids),
      'prepared_chunk_embedding_deleted_count',cardinality(deleted_prepared_embedding_ids)
    ),
    'credential_values_in_report',false
  );
END;
$$;

ALTER FUNCTION public.atomic_unit_purge_credentials_v1(
  uuid,uuid,text,text,timestamptz,uuid,jsonb
) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_purge_credentials_v1(
  uuid,uuid,text,text,timestamptz,uuid,jsonb
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_purge_credentials_v1(
  uuid,uuid,text,text,timestamptz,uuid,jsonb
) TO sara_app;

RESET lock_timeout;
