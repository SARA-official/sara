-- Provider sync upserts can name admission-sensitive columns even when their values do not change.
-- PostgreSQL fires UPDATE OF triggers from the statement target list, so skip those measured no-op
-- updates before advancing the tenant wiki admission epoch. Deletes and real value changes retain
-- the canonical invalidation path from V20261019175500 unchanged.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE OR REPLACE FUNCTION public.object_wiki_invalidate_row_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE row_data record; tenant uuid; source uuid; kind text;
  old_source uuid; old_tenant uuid; account_id uuid; old_account_id uuid;
  thread_id uuid; old_thread_id uuid;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME='external_container' THEN
      IF (OLD.tenant_id,OLD.source_account_id,OLD.product,OLD.deleted_at,OLD.sync_state)
        IS NOT DISTINCT FROM
          (NEW.tenant_id,NEW.source_account_id,NEW.product,NEW.deleted_at,NEW.sync_state)
      THEN RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME='integration_account' THEN
      IF (OLD.tenant_id,OLD.status,OLD.enabled_products,OLD.account_email,OLD.deleted_at)
        IS NOT DISTINCT FROM
          (NEW.tenant_id,NEW.status,NEW.enabled_products,NEW.account_email,NEW.deleted_at)
      THEN RETURN NEW;
      END IF;
    END IF;
  END IF;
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
