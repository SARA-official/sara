-- Object-wiki reads use a stored source-admission verdict. Hard source or policy changes advance a
-- tenant-local epoch in the mutating transaction; a worker may certify/publish only against the
-- exact epoch it inspected. Existing projection RLS remains the final read-time safety check.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE TABLE public.object_wiki_admission_epoch (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
ALTER TABLE public.object_wiki_admission_epoch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_wiki_admission_epoch FORCE ROW LEVEL SECURITY;
CREATE POLICY object_wiki_admission_epoch_owner_v1 ON public.object_wiki_admission_epoch
  FOR ALL TO sara_migration_admin USING (true) WITH CHECK (true);
CREATE POLICY object_wiki_admission_epoch_tenant_read_v1 ON public.object_wiki_admission_epoch
  FOR SELECT TO sara_app USING (tenant_id = public.app_current_tenant_id());
REVOKE ALL ON public.object_wiki_admission_epoch FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.object_wiki_admission_epoch TO sara_app;

CREATE TABLE public.object_wiki_projection_certification (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key uuid NOT NULL,
  projection_id uuid NOT NULL,
  certified_epoch bigint NOT NULL CHECK (certified_epoch >= 1),
  contract_revision text NOT NULL CHECK (char_length(contract_revision) BETWEEN 1 AND 200),
  object_ref_id uuid NOT NULL,
  object_type text NOT NULL CHECK (char_length(object_type) BETWEEN 1 AND 160),
  object_id uuid NOT NULL,
  language text NOT NULL CHECK (char_length(language) BETWEEN 1 AND 32),
  last_authorized_user_id uuid NOT NULL,
  source_object_ref_ids uuid[] NOT NULL DEFAULT '{}',
  source_account_ids uuid[] NOT NULL DEFAULT '{}',
  external_container_ids uuid[] NOT NULL DEFAULT '{}',
  chat_message_ids uuid[] NOT NULL DEFAULT '{}',
  email_message_ids uuid[] NOT NULL DEFAULT '{}',
  email_thread_ids uuid[] NOT NULL DEFAULT '{}',
  email_attachment_ids uuid[] NOT NULL DEFAULT '{}',
  certified_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  refresh_version bigint NOT NULL DEFAULT 0 CHECK (refresh_version >= 0),
  dispatched_epoch bigint CHECK (dispatched_epoch IS NULL OR dispatched_epoch >= 1),
  dispatched_refresh_version bigint NOT NULL DEFAULT 0 CHECK (dispatched_refresh_version >= 0),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, workspace_key, projection_id),
  FOREIGN KEY (tenant_id, workspace_key, projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id) ON DELETE CASCADE,
  CHECK (array_position(source_object_ref_ids, NULL) IS NULL),
  CHECK (array_position(source_account_ids, NULL) IS NULL),
  CHECK (array_position(external_container_ids, NULL) IS NULL),
  CHECK (array_position(chat_message_ids, NULL) IS NULL),
  CHECK (array_position(email_message_ids, NULL) IS NULL),
  CHECK (array_position(email_thread_ids, NULL) IS NULL),
  CHECK (array_position(email_attachment_ids, NULL) IS NULL)
);
CREATE INDEX idx_object_wiki_projection_certification_dirty
  ON public.object_wiki_projection_certification(tenant_id, certified_epoch, updated_at);
CREATE INDEX idx_object_wiki_projection_certification_object_refs
  ON public.object_wiki_projection_certification USING gin(source_object_ref_ids);
CREATE INDEX idx_object_wiki_projection_certification_accounts
  ON public.object_wiki_projection_certification USING gin(source_account_ids);
ALTER TABLE public.object_wiki_projection_certification ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_wiki_projection_certification FORCE ROW LEVEL SECURITY;
CREATE POLICY object_wiki_projection_certification_owner_v1
  ON public.object_wiki_projection_certification FOR ALL TO sara_migration_admin
  USING (true) WITH CHECK (true);
CREATE POLICY object_wiki_projection_certification_tenant_read_v1
  ON public.object_wiki_projection_certification FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
REVOKE ALL ON public.object_wiki_projection_certification
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.object_wiki_projection_certification TO sara_app;

CREATE FUNCTION public.object_wiki_admission_begin_v1(target_tenant_id uuid)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE result_epoch bigint;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize wiki admission snapshot'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES (target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO result_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id = target_tenant_id;
  RETURN result_epoch;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_admission_begin_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_admission_begin_v1(uuid) TO sara_app;

CREATE FUNCTION public.object_wiki_admission_fence_v1(
  target_tenant_id uuid, target_expected_epoch bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE current_epoch bigint;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize wiki admission fence'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES(target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO current_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id=target_tenant_id FOR UPDATE;
  RETURN current_epoch = target_expected_epoch;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_admission_fence_v1(uuid, bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_admission_fence_v1(uuid, bigint) TO sara_app;

CREATE FUNCTION public.object_wiki_mark_admission_dispatched_v1(
  target_tenant_id uuid, target_projection_id uuid, target_epoch bigint,
  target_refresh_version bigint
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize wiki dispatch marker'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.object_wiki_projection_certification AS certification
  SET dispatched_epoch = target_epoch,
      dispatched_refresh_version = target_refresh_version,
      updated_at = transaction_timestamp()
  FROM public.object_wiki_admission_epoch AS epoch
  WHERE certification.tenant_id = target_tenant_id
    AND certification.projection_id = target_projection_id
    AND epoch.tenant_id = certification.tenant_id AND epoch.epoch = target_epoch
    AND certification.refresh_version = target_refresh_version;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_mark_admission_dispatched_v1(uuid, uuid, bigint, bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_mark_admission_dispatched_v1(uuid, uuid, bigint, bigint)
  TO sara_app;

-- Called by hard-change triggers. Epoch serialization happens before projection-head serialization.
-- Certifications at the exact prior epoch are carried only when their reverse manifest proves the
-- changed source cannot affect them. No old application table is queried under elevated context.
CREATE FUNCTION public.object_wiki_invalidate_admission_v1(
  target_tenant_id uuid,
  target_source_kind text,
  target_source_id uuid,
  target_all boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE prior_epoch bigint; next_epoch bigint;
BEGIN
  IF target_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Wiki admission invalidation requires tenant' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES (target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO prior_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id = target_tenant_id FOR UPDATE;
  next_epoch := prior_epoch + 1;
  UPDATE public.object_wiki_admission_epoch
    SET epoch = next_epoch, updated_at = transaction_timestamp()
    WHERE tenant_id = target_tenant_id;
  IF NOT target_all AND target_source_id IS NOT NULL THEN
    UPDATE public.object_wiki_projection_certification AS certification
    SET certified_epoch = next_epoch, updated_at = transaction_timestamp()
    WHERE certification.tenant_id = target_tenant_id
      AND certification.certified_epoch = prior_epoch
      AND NOT CASE target_source_kind
        WHEN 'object_ref' THEN target_source_id = ANY(certification.source_object_ref_ids)
        WHEN 'source_account' THEN target_source_id = ANY(certification.source_account_ids)
        WHEN 'external_container' THEN target_source_id = ANY(certification.external_container_ids)
        WHEN 'chat_message' THEN target_source_id = ANY(certification.chat_message_ids)
        WHEN 'email_message' THEN target_source_id = ANY(certification.email_message_ids)
        WHEN 'email_thread' THEN target_source_id = ANY(certification.email_thread_ids)
        WHEN 'email_attachment' THEN target_source_id = ANY(certification.email_attachment_ids)
        ELSE false
      END;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_admission_v1(uuid, text, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- A content/unit change makes the page stale, not unsafe. Advance the same worker fence, carry
-- every admission verdict to the new epoch, and request refresh only for matching projections.
CREATE FUNCTION public.object_wiki_refresh_admission_v1(
  target_tenant_id uuid, target_source_kind text, target_source_id uuid,
  target_workspace_key uuid DEFAULT NULL, target_language text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE prior_epoch bigint; next_epoch bigint;
BEGIN
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES(target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO prior_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id=target_tenant_id FOR UPDATE;
  next_epoch := prior_epoch + 1;
  UPDATE public.object_wiki_admission_epoch SET epoch=next_epoch,
    updated_at=transaction_timestamp() WHERE tenant_id=target_tenant_id;
  UPDATE public.object_wiki_projection_certification AS certification
  SET certified_epoch=next_epoch,
      refresh_version=refresh_version + CASE WHEN
        CASE target_source_kind
          WHEN 'object_ref' THEN target_source_id=ANY(certification.source_object_ref_ids)
          WHEN 'page' THEN certification.object_ref_id=target_source_id
            AND certification.workspace_key=target_workspace_key
            AND (target_language IS NULL OR certification.language=target_language)
          ELSE false
        END
      THEN 1 ELSE 0 END,
      updated_at=transaction_timestamp()
  WHERE certification.tenant_id=target_tenant_id
    AND certification.certified_epoch=prior_epoch;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_refresh_admission_v1(uuid,text,uuid,uuid,text)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_object_ref_content_refresh_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.object_wiki_refresh_admission_v1(
    NEW.tenant_id,'object_ref',NEW.id,NULL,NULL);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_object_ref_content_refresh_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_write_certification_v1(
  target_tenant_id uuid, target_workspace_key uuid, target_projection_id uuid,
  target_epoch bigint, target_contract_revision text, target_object_ref_id uuid,
  target_object_type text, target_object_id uuid, target_language text,
  target_last_authorized_user_id uuid, target_source_object_ref_ids uuid[],
  target_source_account_ids uuid[], target_external_container_ids uuid[],
  target_chat_message_ids uuid[], target_email_message_ids uuid[],
  target_email_thread_ids uuid[], target_email_attachment_ids uuid[]
) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE projection_record record; subject_record record;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id()
    OR target_epoch < 1 OR target_contract_revision IS NULL
    OR target_object_ref_id IS NULL OR target_last_authorized_user_id IS NULL
  THEN RAISE EXCEPTION 'Invalid wiki admission certification context' USING ERRCODE = '42501'; END IF;
  IF NOT public.atomic_unit_object_ref_visible_v1(target_tenant_id, target_object_ref_id) THEN
    RAISE EXCEPTION 'Wiki certification subject is not visible' USING ERRCODE = '42501';
  END IF;
  IF NOT public.object_projection_visible_flat_v1(
    target_tenant_id, target_workspace_key, target_projection_id
  ) THEN RAISE EXCEPTION 'Wiki certification projection is not safe' USING ERRCODE = '42501'; END IF;
  SELECT object_ref_id, projection_type, language INTO projection_record
  FROM public.object_projection WHERE tenant_id = target_tenant_id
    AND workspace_key = target_workspace_key AND id = target_projection_id;
  SELECT object_type, object_id INTO subject_record FROM public.object_ref
  WHERE tenant_id = target_tenant_id AND id = target_object_ref_id;
  IF NOT FOUND OR projection_record.object_ref_id IS DISTINCT FROM target_object_ref_id
    OR projection_record.projection_type IS DISTINCT FROM 'object_wiki'
    OR projection_record.language IS DISTINCT FROM target_language
    OR subject_record.object_type IS DISTINCT FROM target_object_type
    OR subject_record.object_id IS DISTINCT FROM target_object_id
  THEN RAISE EXCEPTION 'Wiki certification identity mismatch' USING ERRCODE = '23514'; END IF;
  INSERT INTO public.object_wiki_projection_certification(
    tenant_id, workspace_key, projection_id, certified_epoch, contract_revision,
    object_ref_id, object_type, object_id, language, last_authorized_user_id,
    source_object_ref_ids, source_account_ids, external_container_ids, chat_message_ids,
    email_message_ids, email_thread_ids, email_attachment_ids
  ) VALUES (
    target_tenant_id, target_workspace_key, target_projection_id, target_epoch,
    target_contract_revision, target_object_ref_id, target_object_type, target_object_id,
    target_language, target_last_authorized_user_id,
    target_source_object_ref_ids, target_source_account_ids, target_external_container_ids,
    target_chat_message_ids, target_email_message_ids, target_email_thread_ids,
    target_email_attachment_ids
  ) ON CONFLICT (tenant_id, workspace_key, projection_id) DO UPDATE SET
    certified_epoch = EXCLUDED.certified_epoch,
    contract_revision = EXCLUDED.contract_revision,
    object_ref_id = EXCLUDED.object_ref_id, object_type = EXCLUDED.object_type,
    object_id = EXCLUDED.object_id, language = EXCLUDED.language,
    last_authorized_user_id = EXCLUDED.last_authorized_user_id,
    source_object_ref_ids = EXCLUDED.source_object_ref_ids,
    source_account_ids = EXCLUDED.source_account_ids,
    external_container_ids = EXCLUDED.external_container_ids,
    chat_message_ids = EXCLUDED.chat_message_ids,
    email_message_ids = EXCLUDED.email_message_ids,
    email_thread_ids = EXCLUDED.email_thread_ids,
    email_attachment_ids = EXCLUDED.email_attachment_ids,
    dispatched_epoch = NULL,
    dispatched_refresh_version = object_wiki_projection_certification.refresh_version,
    certified_at = transaction_timestamp(), updated_at = transaction_timestamp();
  DELETE FROM public.object_wiki_projection_certification AS historical
  WHERE historical.tenant_id=target_tenant_id
    AND historical.workspace_key=target_workspace_key
    AND historical.object_ref_id=target_object_ref_id
    AND historical.language=target_language
    AND historical.projection_id<>target_projection_id;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_write_certification_v1(
  uuid, uuid, uuid, bigint, text, uuid, text, uuid, text, uuid,
  uuid[], uuid[], uuid[], uuid[], uuid[], uuid[], uuid[]
) FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_certify_current_projection_v1(
  target_tenant_id uuid, target_workspace_key uuid, target_projection_id uuid,
  target_expected_epoch bigint, target_contract_revision text, target_object_ref_id uuid,
  target_object_type text, target_object_id uuid, target_language text,
  target_last_authorized_user_id uuid, target_source_object_ref_ids uuid[],
  target_source_account_ids uuid[], target_external_container_ids uuid[],
  target_chat_message_ids uuid[], target_email_message_ids uuid[],
  target_email_thread_ids uuid[], target_email_attachment_ids uuid[]
) RETURNS TABLE(certification_status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE current_epoch bigint;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize wiki certification' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES(target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO current_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id=target_tenant_id FOR UPDATE;
  IF current_epoch <> target_expected_epoch THEN
    RETURN QUERY SELECT 'admission_epoch_conflict'::text; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.object_projection_head WHERE tenant_id=target_tenant_id
    AND workspace_key=target_workspace_key AND current_projection_id=target_projection_id
    AND exposure_state='current') THEN
    RETURN QUERY SELECT 'head_conflict'::text; RETURN;
  END IF;
  PERFORM public.object_wiki_write_certification_v1(
    target_tenant_id,target_workspace_key,target_projection_id,target_expected_epoch,
    target_contract_revision,target_object_ref_id,target_object_type,target_object_id,target_language,
    target_last_authorized_user_id,target_source_object_ref_ids,target_source_account_ids,
    target_external_container_ids,target_chat_message_ids,target_email_message_ids,
    target_email_thread_ids,target_email_attachment_ids);
  RETURN QUERY SELECT 'certified'::text;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_certify_current_projection_v1(
  uuid, uuid, uuid, bigint, text, uuid, text, uuid, text, uuid,
  uuid[], uuid[], uuid[], uuid[], uuid[], uuid[], uuid[]
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_certify_current_projection_v1(
  uuid, uuid, uuid, bigint, text, uuid, text, uuid, text, uuid,
  uuid[], uuid[], uuid[], uuid[], uuid[], uuid[], uuid[]
) TO sara_app;

CREATE FUNCTION public.object_wiki_projection_commit_head_v1(
  target_tenant_id uuid, target_workspace_key uuid, target_object_ref_id uuid,
  target_projection_type text, target_language text, target_head_key_hash bytea,
  target_new_projection_id uuid, target_source_operation_id uuid,
  target_writer_decision_id uuid, target_writer_decision_revision text,
  target_selection_revision text, target_expected_head_version bigint,
  target_expected_epoch bigint, target_contract_revision text,
  target_cert_object_ref_id uuid, target_object_type text, target_object_id uuid,
  target_cert_language text, target_last_authorized_user_id uuid,
  target_source_object_ref_ids uuid[], target_source_account_ids uuid[],
  target_external_container_ids uuid[], target_chat_message_ids uuid[],
  target_email_message_ids uuid[], target_email_thread_ids uuid[], target_email_attachment_ids uuid[]
) RETURNS TABLE(commit_status text, resulting_head_version bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE current_epoch bigint; committed record;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize wiki head commit' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES(target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO current_epoch FROM public.object_wiki_admission_epoch
    WHERE tenant_id=target_tenant_id FOR UPDATE;
  IF current_epoch <> target_expected_epoch THEN
    RETURN QUERY SELECT 'admission_epoch_conflict'::text, 0::bigint; RETURN;
  END IF;
  SELECT * INTO committed FROM public.object_projection_commit_head_v1(
    target_tenant_id,target_workspace_key,target_object_ref_id,target_projection_type,
    target_language,target_head_key_hash,target_new_projection_id,target_source_operation_id,
    target_writer_decision_id,target_writer_decision_revision,target_selection_revision,
    target_expected_head_version);
  IF committed.commit_status IN ('committed','exact_retry') THEN
    PERFORM public.object_wiki_write_certification_v1(
      target_tenant_id,target_workspace_key,target_new_projection_id,target_expected_epoch,
      target_contract_revision,target_cert_object_ref_id,target_object_type,target_object_id,
      target_cert_language,target_last_authorized_user_id,target_source_object_ref_ids,
      target_source_account_ids,target_external_container_ids,target_chat_message_ids,
      target_email_message_ids,target_email_thread_ids,target_email_attachment_ids);
  END IF;
  RETURN QUERY SELECT committed.commit_status::text, committed.resulting_head_version::bigint;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_projection_commit_head_v1(
  uuid,uuid,uuid,text,text,bytea,uuid,uuid,uuid,text,text,bigint,bigint,text,
  uuid,text,uuid,text,uuid,uuid[],uuid[],uuid[],uuid[],uuid[],uuid[],uuid[]
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_projection_commit_head_v1(
  uuid,uuid,uuid,text,text,bytea,uuid,uuid,uuid,text,text,bigint,bigint,text,
  uuid,text,uuid,text,uuid,uuid[],uuid[],uuid[],uuid[],uuid[],uuid[],uuid[]
) TO sara_app;

-- Row trigger adapters use OLD/NEW tenant/id values only. They never infer an empty affected set by
-- querying an RLS-protected source table from a background session without app GUCs.
CREATE FUNCTION public.object_wiki_invalidate_row_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; tenant uuid; source uuid; kind text;
  old_source uuid; old_tenant uuid; account_id uuid; old_account_id uuid;
  thread_id uuid; old_thread_id uuid;
BEGIN
  IF TG_OP='DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  tenant := (to_jsonb(row_data)->>'tenant_id')::uuid;
  kind := TG_ARGV[0];
  IF kind='object_ref' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  ELSIF kind='source_account' THEN
    source := CASE WHEN TG_TABLE_NAME='integration_account'
      THEN (to_jsonb(row_data)->>'id')::uuid
      ELSE (to_jsonb(row_data)->>'source_account_id')::uuid END;
  ELSIF kind='external_container' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  ELSIF kind='email_message' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  ELSIF kind='email_thread' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  ELSIF kind='email_attachment' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  END IF;
  PERFORM public.object_wiki_invalidate_admission_v1(tenant,kind,source,TG_ARGV[1]='all');
  IF TG_OP='UPDATE' THEN
    old_tenant := (to_jsonb(OLD)->>'tenant_id')::uuid;
    IF kind='object_ref' THEN old_source := OLD.id;
    ELSIF kind='source_account' THEN
      old_source := CASE WHEN TG_TABLE_NAME='integration_account' THEN OLD.id
        ELSE (to_jsonb(OLD)->>'source_account_id')::uuid END;
    ELSE old_source := (to_jsonb(OLD)->>'id')::uuid;
    END IF;
    IF (old_tenant,old_source) IS DISTINCT FROM (tenant,source) THEN
      PERFORM public.object_wiki_invalidate_admission_v1(
        old_tenant,kind,old_source,TG_ARGV[1]='all');
    END IF;
  END IF;
  IF TG_TABLE_NAME='external_container' THEN
    account_id := (to_jsonb(row_data)->>'source_account_id')::uuid;
    PERFORM public.object_wiki_invalidate_admission_v1(tenant,'source_account',account_id,false);
    IF TG_OP='UPDATE' THEN
      old_account_id := OLD.source_account_id;
      IF old_account_id IS DISTINCT FROM account_id THEN
        PERFORM public.object_wiki_invalidate_admission_v1(
          OLD.tenant_id,'source_account',old_account_id,false);
      END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME='email_message' THEN
    thread_id := (to_jsonb(row_data)->>'thread_id')::uuid;
    IF thread_id IS NOT NULL THEN
      PERFORM public.object_wiki_invalidate_admission_v1(
        tenant,'email_thread',thread_id,false);
    END IF;
    IF TG_OP='UPDATE' THEN
      old_thread_id := OLD.thread_id;
      IF old_thread_id IS NOT NULL AND old_thread_id IS DISTINCT FROM thread_id THEN
        PERFORM public.object_wiki_invalidate_admission_v1(
          OLD.tenant_id,'email_thread',old_thread_id,false);
      END IF;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_row_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_invalidate_unscoped_v1(
  target_source_kind text, target_source_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE affected_tenant uuid; matched boolean := false;
  context_tenant uuid := public.app_current_tenant_id();
BEGIN
  FOR affected_tenant IN
    SELECT DISTINCT certification.tenant_id
    FROM public.object_wiki_projection_certification AS certification
    WHERE CASE target_source_kind
      WHEN 'chat_message' THEN target_source_id = ANY(certification.chat_message_ids)
      WHEN 'email_message' THEN target_source_id = ANY(certification.email_message_ids)
      WHEN 'email_thread' THEN target_source_id = ANY(certification.email_thread_ids)
      ELSE false
    END
  LOOP
    matched := true;
    PERFORM public.object_wiki_invalidate_admission_v1(
      affected_tenant,target_source_kind,target_source_id,false);
  END LOOP;
  IF NOT matched THEN
    -- The changed row can race a worker that has snapshotted an epoch but has not certified yet.
    -- With no reverse-manifest owner, invalidate every tenant that has an active epoch fence.
    IF context_tenant IS NOT NULL THEN
      PERFORM public.object_wiki_invalidate_admission_v1(
        context_tenant,target_source_kind,target_source_id,true);
    ELSE
      FOR affected_tenant IN SELECT tenant_id FROM public.object_wiki_admission_epoch LOOP
        PERFORM public.object_wiki_invalidate_admission_v1(
          affected_tenant,target_source_kind,target_source_id,true);
      END LOOP;
    END IF;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_unscoped_v1(text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_invalidate_unscoped_row_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; source uuid; old_source uuid;
BEGIN
  IF TG_OP='DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  source := (to_jsonb(row_data)->>TG_ARGV[1])::uuid;
  PERFORM public.object_wiki_invalidate_unscoped_v1(TG_ARGV[0],source);
  IF TG_OP='UPDATE' THEN
    old_source := (to_jsonb(OLD)->>TG_ARGV[1])::uuid;
    IF old_source IS DISTINCT FROM source THEN
      PERFORM public.object_wiki_invalidate_unscoped_v1(TG_ARGV[0],old_source);
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_unscoped_row_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_projection_refresh_requested_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.exposure_state <> 'current' OR NEW.current_projection_id IS NULL THEN
    PERFORM public.object_wiki_refresh_admission_v1(
      NEW.tenant_id,'page',NEW.object_ref_id,NEW.workspace_key,NEW.language);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_projection_refresh_requested_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_atomic_head_refresh_requested_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE should_refresh boolean := false;
BEGIN
  IF TG_OP='INSERT' THEN
    should_refresh := true;
  ELSIF TG_OP='UPDATE' THEN
    should_refresh := OLD.current_unit_id IS NOT DISTINCT FROM NEW.current_unit_id
      AND OLD.contradiction_group_id IS NOT DISTINCT FROM NEW.contradiction_group_id
      AND OLD.exposure_state IS NOT DISTINCT FROM NEW.exposure_state
      AND OLD.updated_at IS DISTINCT FROM NEW.updated_at;
  END IF;
  IF should_refresh THEN
    PERFORM public.object_wiki_refresh_admission_v1(
      NEW.tenant_id,'object_ref',NEW.subject_object_ref_id,NULL,NULL);
    IF NEW.primary_scope_object_ref_id IS DISTINCT FROM NEW.subject_object_ref_id THEN
      PERFORM public.object_wiki_refresh_admission_v1(
        NEW.tenant_id,'object_ref',NEW.primary_scope_object_ref_id,NULL,NULL);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_atomic_head_refresh_requested_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Platform heartbeat metadata only: returns tenant ids, never page/source payload. Per-tenant
-- dispatch still re-enters the ordinary tenant worker context before reading or enqueueing rows.
CREATE FUNCTION public.object_wiki_admission_dirty_tenants_v1(
  target_contract_revision text, target_limit integer
)
RETURNS TABLE(tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT public.app_is_platform_admin()
    OR target_contract_revision IS NULL
    OR char_length(target_contract_revision) NOT BETWEEN 1 AND 200
    OR target_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Wiki dirty-tenant discovery is not authorized' USING ERRCODE='42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT certification.tenant_id
  FROM public.object_wiki_projection_certification AS certification
  JOIN public.object_wiki_admission_epoch AS epoch USING (tenant_id)
  WHERE (
       certification.certified_epoch <> epoch.epoch
    OR certification.contract_revision <> target_contract_revision
    OR certification.refresh_version <> certification.dispatched_refresh_version
  ) AND (
       certification.dispatched_epoch IS DISTINCT FROM epoch.epoch
    OR certification.refresh_version <> certification.dispatched_refresh_version
  )
  ORDER BY certification.tenant_id
  LIMIT target_limit;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_admission_dirty_tenants_v1(text, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_admission_dirty_tenants_v1(text, integer) TO sara_app;

CREATE TRIGGER object_wiki_object_ref_admission_change
AFTER UPDATE OF visibility_scope,privacy_flags,no_ai_usage,deleted_at,source_account_id OR DELETE
ON public.object_ref FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('object_ref','one');
CREATE TRIGGER object_wiki_object_ref_content_refresh
AFTER UPDATE OF source_hash,source_version ON public.object_ref
FOR EACH ROW
WHEN (OLD.source_hash IS DISTINCT FROM NEW.source_hash OR OLD.source_version IS DISTINCT FROM NEW.source_version)
EXECUTE FUNCTION public.object_wiki_object_ref_content_refresh_v1();
CREATE TRIGGER object_wiki_admission_rule_change
AFTER INSERT OR UPDATE OR DELETE ON public.semantic_source_admission_rule
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('policy','all');
CREATE TRIGGER object_wiki_account_admission_change
AFTER UPDATE OF status,enabled_products,account_email,deleted_at OR DELETE ON public.integration_account
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('source_account','one');
CREATE TRIGGER object_wiki_mailbox_identity_admission_change
AFTER INSERT OR UPDATE OR DELETE ON public.mailbox_identity_profile
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('policy','all');
CREATE TRIGGER object_wiki_email_message_admission_change
AFTER INSERT OR UPDATE OF source_account_id,thread_id,from_email_norm,to_emails_norm,
  cc_emails_norm,bcc_emails_norm,direction,sent_at,received_at,ingested_at,deleted_at,sync_state OR DELETE
ON public.email_message FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('email_message','one');
CREATE TRIGGER object_wiki_email_thread_admission_change
AFTER UPDATE OF source_account_id,last_direction,last_message_at,last_sender,deleted_at,sync_state OR DELETE ON public.email_thread
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('email_thread','one');
CREATE TRIGGER object_wiki_email_attachment_admission_change
AFTER UPDATE OF source_account_id,email_message_id,mime_type,size_bytes,deleted_at,sync_state OR DELETE
ON public.email_attachment FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('email_attachment','one');
CREATE TRIGGER object_wiki_external_container_admission_change
AFTER UPDATE OF source_account_id,product,deleted_at,sync_state OR DELETE ON public.external_container
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('external_container','one');
CREATE TRIGGER object_wiki_chat_message_admission_change
AFTER UPDATE OF role,ai_context_enabled,created_at,thread_id OR DELETE ON public.chat_messages
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_unscoped_row_v1('chat_message','id');
CREATE TRIGGER object_wiki_thread_participant_admission_change
AFTER INSERT OR UPDATE OR DELETE ON public.thread_participant
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_unscoped_row_v1('email_thread','thread_id');
CREATE TRIGGER object_wiki_email_message_container_admission_change
AFTER INSERT OR UPDATE OR DELETE ON public.email_message_container
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_unscoped_row_v1('email_message','email_message_id');
CREATE TRIGGER object_wiki_projection_refresh_requested
AFTER UPDATE OF exposure_state,current_projection_id ON public.object_projection_head
FOR EACH ROW
WHEN (NEW.exposure_state <> 'current' OR NEW.current_projection_id IS NULL)
EXECUTE FUNCTION public.object_wiki_projection_refresh_requested_v1();
CREATE TRIGGER object_wiki_atomic_head_refresh_requested
AFTER INSERT OR UPDATE OF updated_at ON public.atomic_unit_head
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_atomic_head_refresh_requested_v1();
