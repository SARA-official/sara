-- The tenant epoch fences worker admission snapshots; it is not a read-validity marker. Keep a
-- page servable across unrelated and soft source changes, while synchronously denying only pages
-- whose reverse manifest intersects a change that can hide previously certified content.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.object_wiki_projection_certification
  ADD COLUMN admission_valid boolean NOT NULL DEFAULT false,
  ADD COLUMN certified_refresh_version bigint NOT NULL DEFAULT 0
    CHECK (certified_refresh_version >= 0);

-- Only a verdict certified at the current writer fence is safe to carry into the new marker.
UPDATE public.object_wiki_projection_certification AS certification
SET admission_valid = true,
    updated_at = transaction_timestamp()
FROM public.object_wiki_admission_epoch AS epoch
WHERE epoch.tenant_id = certification.tenant_id
  AND certification.certified_epoch = epoch.epoch;

-- Older email manifests recorded only currently eligible containers. Keep their last page stored,
-- but require the ordinary worker to certify the complete linked-container dependency set before
-- it can be served through the new marker.
UPDATE public.object_wiki_projection_certification
SET admission_valid = false,
    refresh_version = refresh_version + 1,
    dispatched_epoch = NULL,
    updated_at = transaction_timestamp()
WHERE cardinality(email_message_ids) > 0;

-- A legacy row that was already behind cannot be proved fresh from the old dispatch marker alone.
-- Leave its zero refresh certification in place so it remains servable but gets one recertification.
-- Rows whose admission verdict was not at the current writer fence must be rediscovered even when
-- the old queue marker says their prior request was dispatched.
UPDATE public.object_wiki_projection_certification
SET dispatched_epoch = NULL,
    updated_at = transaction_timestamp()
WHERE NOT admission_valid;

CREATE OR REPLACE FUNCTION public.object_wiki_invalidate_admission_v1(
  target_tenant_id uuid,
  target_source_kind text,
  target_source_id uuid,
  target_all boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF target_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Wiki admission invalidation requires tenant' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES (target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  UPDATE public.object_wiki_admission_epoch
    SET epoch = epoch + 1, updated_at = transaction_timestamp()
    WHERE tenant_id = target_tenant_id;

  UPDATE public.object_wiki_projection_certification AS certification
  SET admission_valid = false,
      refresh_version = certification.refresh_version + 1,
      dispatched_epoch = NULL,
      updated_at = transaction_timestamp()
  WHERE certification.tenant_id = target_tenant_id
    AND (
      target_all
      OR CASE target_source_kind
        WHEN 'object_ref' THEN target_source_id = ANY(certification.source_object_ref_ids)
        WHEN 'source_account' THEN target_source_id = ANY(certification.source_account_ids)
        WHEN 'external_container' THEN
          target_source_id = ANY(certification.external_container_ids)
        WHEN 'chat_message' THEN target_source_id = ANY(certification.chat_message_ids)
        WHEN 'email_message' THEN target_source_id = ANY(certification.email_message_ids)
        WHEN 'email_thread' THEN target_source_id = ANY(certification.email_thread_ids)
        WHEN 'email_attachment' THEN target_source_id = ANY(certification.email_attachment_ids)
        ELSE false
      END
    );
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_admission_v1(uuid, text, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE FUNCTION public.object_wiki_refresh_admission_v1(
  target_tenant_id uuid, target_source_kind text, target_source_id uuid,
  target_workspace_key uuid DEFAULT NULL, target_language text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF target_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Wiki admission refresh requires tenant' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.object_wiki_admission_epoch(tenant_id) VALUES(target_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
  UPDATE public.object_wiki_admission_epoch
    SET epoch=epoch + 1, updated_at=transaction_timestamp()
    WHERE tenant_id=target_tenant_id;

  UPDATE public.object_wiki_projection_certification AS certification
  SET refresh_version=certification.refresh_version + 1,
      dispatched_epoch=NULL,
      updated_at=transaction_timestamp()
  WHERE certification.tenant_id=target_tenant_id
    AND CASE target_source_kind
      WHEN 'object_ref' THEN target_source_id=ANY(certification.source_object_ref_ids)
      WHEN 'source_account' THEN target_source_id=ANY(certification.source_account_ids)
      WHEN 'external_container' THEN
        target_source_id=ANY(certification.external_container_ids)
      WHEN 'chat_message' THEN target_source_id=ANY(certification.chat_message_ids)
      WHEN 'email_message' THEN target_source_id=ANY(certification.email_message_ids)
      WHEN 'email_thread' THEN target_source_id=ANY(certification.email_thread_ids)
      WHEN 'email_attachment' THEN target_source_id=ANY(certification.email_attachment_ids)
      WHEN 'page' THEN certification.object_ref_id=target_source_id
        AND certification.workspace_key=target_workspace_key
        AND (target_language IS NULL OR certification.language=target_language)
      ELSE false
    END;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_refresh_admission_v1(uuid,text,uuid,uuid,text)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE FUNCTION public.object_wiki_write_certification_v1(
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
    email_message_ids, email_thread_ids, email_attachment_ids, admission_valid,
    certified_refresh_version
  ) VALUES (
    target_tenant_id, target_workspace_key, target_projection_id, target_epoch,
    target_contract_revision, target_object_ref_id, target_object_type, target_object_id,
    target_language, target_last_authorized_user_id,
    target_source_object_ref_ids, target_source_account_ids, target_external_container_ids,
    target_chat_message_ids, target_email_message_ids, target_email_thread_ids,
    target_email_attachment_ids, true, 0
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
    admission_valid = true,
    certified_refresh_version = object_wiki_projection_certification.refresh_version,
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

CREATE OR REPLACE FUNCTION public.object_wiki_admission_dirty_tenants_v1(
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
  WHERE (
       NOT certification.admission_valid
    OR certification.contract_revision <> target_contract_revision
    OR certification.certified_refresh_version <> certification.refresh_version
  ) AND (
       certification.dispatched_epoch IS NULL
    OR certification.refresh_version <> certification.dispatched_refresh_version
  )
  ORDER BY certification.tenant_id
  LIMIT target_limit;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_admission_dirty_tenants_v1(text, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_wiki_admission_dirty_tenants_v1(text, integer) TO sara_app;

-- A reverse-manifest miss still advances the writer fence, but cannot take unrelated pages down.
CREATE OR REPLACE FUNCTION public.object_wiki_invalidate_unscoped_v1(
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
    IF context_tenant IS NOT NULL THEN
      PERFORM public.object_wiki_invalidate_admission_v1(
        context_tenant,target_source_kind,target_source_id,false);
    ELSE
      FOR affected_tenant IN SELECT epoch.tenant_id FROM public.object_wiki_admission_epoch AS epoch LOOP
        PERFORM public.object_wiki_invalidate_admission_v1(
          affected_tenant,target_source_kind,target_source_id,false);
      END LOOP;
    END IF;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_invalidate_unscoped_v1(text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Provider upserts name many admission columns. Ignore exact no-ops, classify visibility gains as
-- soft, and keep losses hard. Policy-relevant message/thread/attachment changes remain hard.
CREATE OR REPLACE FUNCTION public.object_wiki_invalidate_row_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; tenant uuid; source uuid; kind text;
  old_source uuid; old_tenant uuid;
  thread_id uuid; old_thread_id uuid; hard_change boolean := true;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME='external_container' THEN
      IF (OLD.tenant_id,OLD.source_account_id,OLD.product,OLD.deleted_at,OLD.sync_state)
        IS NOT DISTINCT FROM
          (NEW.tenant_id,NEW.source_account_id,NEW.product,NEW.deleted_at,NEW.sync_state)
      THEN RETURN NEW;
      END IF;
      hard_change := OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
        OR OLD.source_account_id IS DISTINCT FROM NEW.source_account_id
        OR OLD.product IS DISTINCT FROM NEW.product
        OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at;
    ELSIF TG_TABLE_NAME='integration_account' THEN
      IF (OLD.tenant_id,OLD.status,OLD.enabled_products,OLD.account_email,OLD.deleted_at)
        IS NOT DISTINCT FROM
          (NEW.tenant_id,NEW.status,NEW.enabled_products,NEW.account_email,NEW.deleted_at)
      THEN RETURN NEW;
      END IF;
      hard_change := OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
        OR (OLD.status='active' AND NEW.status IS DISTINCT FROM 'active')
        OR NOT (
          COALESCE(to_jsonb(NEW.enabled_products),'[]'::jsonb)
          @> COALESCE(to_jsonb(OLD.enabled_products),'[]'::jsonb)
        )
        OR OLD.account_email IS DISTINCT FROM NEW.account_email
        OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL);
    ELSIF TG_TABLE_NAME='email_message' THEN
      IF (OLD.tenant_id,OLD.source_account_id,OLD.thread_id,OLD.from_email_norm,
          OLD.to_emails_norm,OLD.cc_emails_norm,OLD.bcc_emails_norm,OLD.direction,
          OLD.sent_at,OLD.received_at,OLD.ingested_at,OLD.deleted_at,OLD.sync_state)
        IS NOT DISTINCT FROM
         (NEW.tenant_id,NEW.source_account_id,NEW.thread_id,NEW.from_email_norm,
          NEW.to_emails_norm,NEW.cc_emails_norm,NEW.bcc_emails_norm,NEW.direction,
          NEW.sent_at,NEW.received_at,NEW.ingested_at,NEW.deleted_at,NEW.sync_state)
      THEN RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME='email_thread' THEN
      IF (OLD.tenant_id,OLD.source_account_id,OLD.last_direction,OLD.last_message_at,
          OLD.last_sender,OLD.deleted_at,OLD.sync_state)
        IS NOT DISTINCT FROM
         (NEW.tenant_id,NEW.source_account_id,NEW.last_direction,NEW.last_message_at,
          NEW.last_sender,NEW.deleted_at,NEW.sync_state)
      THEN RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME='email_attachment' THEN
      IF (OLD.tenant_id,OLD.source_account_id,OLD.email_message_id,OLD.mime_type,
          OLD.size_bytes,OLD.deleted_at,OLD.sync_state)
        IS NOT DISTINCT FROM
         (NEW.tenant_id,NEW.source_account_id,NEW.email_message_id,NEW.mime_type,
          NEW.size_bytes,NEW.deleted_at,NEW.sync_state)
      THEN RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME='object_ref' THEN
      IF (OLD.tenant_id,OLD.visibility_scope,OLD.privacy_flags,OLD.no_ai_usage,
          OLD.deleted_at,OLD.source_account_id)
        IS NOT DISTINCT FROM
         (NEW.tenant_id,NEW.visibility_scope,NEW.privacy_flags,NEW.no_ai_usage,
          NEW.deleted_at,NEW.source_account_id)
      THEN RETURN NEW;
      END IF;
      hard_change := OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
        OR OLD.visibility_scope IS DISTINCT FROM NEW.visibility_scope
        OR OLD.privacy_flags IS DISTINCT FROM NEW.privacy_flags
        OR (OLD.no_ai_usage IS DISTINCT FROM TRUE AND NEW.no_ai_usage IS TRUE)
        OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
        OR OLD.source_account_id IS DISTINCT FROM NEW.source_account_id;
    END IF;
  ELSIF TG_OP='INSERT' THEN
    hard_change := false;
  END IF;

  IF TG_OP='DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  tenant := (to_jsonb(row_data)->>'tenant_id')::uuid;
  kind := TG_ARGV[0];
  IF kind='object_ref' THEN source := (to_jsonb(row_data)->>'id')::uuid;
  ELSIF kind='source_account' THEN
    source := CASE WHEN TG_TABLE_NAME='integration_account'
      THEN (to_jsonb(row_data)->>'id')::uuid
      ELSE (to_jsonb(row_data)->>'source_account_id')::uuid END;
  ELSIF kind IN ('external_container','email_message','email_thread','email_attachment') THEN
    source := (to_jsonb(row_data)->>'id')::uuid;
  END IF;
  IF hard_change THEN
    PERFORM public.object_wiki_invalidate_admission_v1(tenant,kind,source,TG_ARGV[1]='all');
  ELSE
    PERFORM public.object_wiki_refresh_admission_v1(tenant,kind,source,NULL,NULL);
  END IF;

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

  IF TG_TABLE_NAME='email_message' THEN
    thread_id := (to_jsonb(row_data)->>'thread_id')::uuid;
    IF thread_id IS NOT NULL THEN
      IF hard_change THEN
        PERFORM public.object_wiki_invalidate_admission_v1(
          tenant,'email_thread',thread_id,false);
      ELSE
        PERFORM public.object_wiki_refresh_admission_v1(
          tenant,'email_thread',thread_id,NULL,NULL);
      END IF;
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

CREATE FUNCTION public.object_wiki_policy_admission_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; tenant uuid; source uuid; kind text;
BEGIN
  IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
  IF TG_OP='DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  tenant := (to_jsonb(row_data)->>'tenant_id')::uuid;
  source := (to_jsonb(row_data)->>'source_object_ref_id')::uuid;
  IF source IS NOT NULL THEN kind := 'object_ref';
  ELSE
    source := (to_jsonb(row_data)->>'external_container_id')::uuid;
    IF source IS NOT NULL THEN kind := 'external_container';
    ELSE
      source := (to_jsonb(row_data)->>'source_account_id')::uuid;
      IF source IS NOT NULL THEN kind := 'source_account'; ELSE kind := 'policy'; END IF;
    END IF;
  END IF;
  PERFORM public.object_wiki_invalidate_admission_v1(tenant,kind,source,source IS NULL);
  IF TG_OP='UPDATE' THEN
    tenant := OLD.tenant_id;
    source := OLD.source_object_ref_id;
    IF source IS NOT NULL THEN kind := 'object_ref';
    ELSIF OLD.external_container_id IS NOT NULL THEN
      kind := 'external_container'; source := OLD.external_container_id;
    ELSIF OLD.source_account_id IS NOT NULL THEN
      kind := 'source_account'; source := OLD.source_account_id;
    ELSE kind := 'policy'; source := NULL; END IF;
    PERFORM public.object_wiki_invalidate_admission_v1(tenant,kind,source,source IS NULL);
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_policy_admission_change_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.object_wiki_mailbox_identity_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; tenant uuid; account uuid;
BEGIN
  -- The prepared-email writer refreshes hashes and metadata on an otherwise identical profile.
  -- Only fields consulted by source admission can change the stored verdict.
  IF TG_OP='UPDATE'
    AND (OLD.tenant_id,OLD.source_account_id,OLD.identity_email_norm,
         OLD.is_owned_reply_identity)
      IS NOT DISTINCT FROM
        (NEW.tenant_id,NEW.source_account_id,NEW.identity_email_norm,
         NEW.is_owned_reply_identity)
  THEN RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN row_data := OLD; ELSE row_data := NEW; END IF;
  tenant := (to_jsonb(row_data)->>'tenant_id')::uuid;
  account := (to_jsonb(row_data)->>'source_account_id')::uuid;
  PERFORM public.object_wiki_invalidate_admission_v1(
    tenant,CASE WHEN account IS NULL THEN 'policy' ELSE 'source_account' END,
    account,account IS NULL);
  IF TG_OP='UPDATE' AND (OLD.tenant_id,OLD.source_account_id)
      IS DISTINCT FROM (NEW.tenant_id,NEW.source_account_id) THEN
    PERFORM public.object_wiki_invalidate_admission_v1(
      OLD.tenant_id,CASE WHEN OLD.source_account_id IS NULL THEN 'policy' ELSE 'source_account' END,
      OLD.source_account_id,OLD.source_account_id IS NULL);
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.object_wiki_mailbox_identity_change_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE FUNCTION public.object_wiki_invalidate_unscoped_row_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; source uuid; old_source uuid;
BEGIN
  IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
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

DROP TRIGGER object_wiki_admission_rule_change ON public.semantic_source_admission_rule;
CREATE TRIGGER object_wiki_admission_rule_change
AFTER INSERT OR UPDATE OR DELETE ON public.semantic_source_admission_rule
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_policy_admission_change_v1();

DROP TRIGGER object_wiki_mailbox_identity_admission_change ON public.mailbox_identity_profile;
CREATE TRIGGER object_wiki_mailbox_identity_admission_change
AFTER INSERT OR UPDATE OR DELETE ON public.mailbox_identity_profile
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_mailbox_identity_change_v1();
