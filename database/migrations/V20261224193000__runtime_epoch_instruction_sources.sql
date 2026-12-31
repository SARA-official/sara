-- Only a change that can alter a chat's instructions or rights advances the counters.
-- Two unrelated writers advanced them: a row trigger on a partition reports the partition's name,
-- so every candidate of any subject fell into "ELSE true"; and the session report rewrites one
-- tenant setting that no configuration reader uses. Those false alarms also hid real gaps, closed
-- here: rules about a chat thread, a source that is withheld, deleted or private again, and a trashed
-- side of a contested head. No table, grant or policy changes.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- Subjects the instruction reader and its rule cache load: the user and the tenant. For these three
-- labels the label decides: the reader also follows object links, so a fact about a contact that is
-- linked to the user is part of the user's cached rules and facts.
CREATE FUNCTION public.runtime_configuration_epoch_instruction_subject_v1(
  p_tenant_id uuid, p_ref_id uuid, p_label_key text
) RETURNS boolean
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  SELECT p_ref_id IS NOT NULL AND (p_label_key IN ('chat.stable_constraint', 'chat.terminology', 'chat.source_fact')
    OR EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id = p_tenant_id AND ref.id = p_ref_id
      AND ref.object_type IN ('user', 'tenant')))
$$;
ALTER FUNCTION public.runtime_configuration_epoch_instruction_subject_v1(uuid, uuid, text)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_instruction_subject_v1(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- The trigger owner cannot read atomic_unit_head or atomic_unit_transition under forced RLS, so the
-- former closure over heads was always empty. The unit's own subject is readable and sufficient.
CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_user_unit_v1(p_tenant_id uuid, p_unit_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RETURN p_unit_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.atomic_unit unit
    WHERE unit.tenant_id = p_tenant_id AND unit.id = p_unit_id
      AND unit.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND public.runtime_configuration_epoch_instruction_subject_v1(
        unit.tenant_id, unit.subject_object_ref_id, unit.label_key));
END
$function$;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_user_relevant_v1(p_table text, p_row jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE row_tenant uuid := (p_row->>'tenant_id')::uuid;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN false; END IF;
  CASE p_table
    -- The WHEN clauses of these triggers already select the relevant rows.
    WHEN 'object_ref', 'atomic_unit_trash', 'chat_threads' THEN RETURN true;
    WHEN 'atomic_unit_head', 'atomic_unit', 'atomic_unit_candidate' THEN
      RETURN public.runtime_configuration_epoch_instruction_subject_v1(row_tenant,
        (p_row->>'subject_object_ref_id')::uuid, p_row->>'label_key');
    WHEN 'atomic_unit_transition' THEN
      RETURN public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'unit_id')::uuid)
        OR public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'superseding_unit_id')::uuid);
    WHEN 'atomic_unit_assessment', 'atomic_unit_derivation_source', 'atomic_unit_evidence' THEN
      RETURN public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'unit_id')::uuid);
    WHEN 'prepared_object_requirement', 'prepared_retrieval_index_state', 'prepared_job' THEN
      RETURN public.runtime_configuration_epoch_user_subject_v1(row_tenant,
        (p_row->>'object_ref_id')::uuid);
    WHEN 'prepared_object_relation_candidate' THEN
      RETURN public.runtime_configuration_epoch_user_subject_v1(row_tenant,
          (p_row->>'source_object_ref_id')::uuid)
        OR public.runtime_configuration_epoch_user_subject_v1(row_tenant,
          (p_row->>'target_object_ref_id')::uuid);
    WHEN 'object_wiki_admission_epoch' THEN RETURN false;
    ELSE RETURN true; -- Explicit membership/profile/privacy sources, never inferred table names.
  END CASE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_source_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE old_row jsonb; new_row jsonb; source_row jsonb; source_scope text;
  mapped_tenant uuid; found_tenant boolean;
  -- A row trigger on a partition reports the partition. The rules below name the parent table.
  source_table text := coalesce((SELECT relname FROM pg_catalog.pg_class
    WHERE oid = pg_catalog.pg_partition_root(TG_RELID)), TG_TABLE_NAME);
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_NARGS <> 1 OR TG_ARGV[0] NOT IN ('config', 'user') THEN
    RAISE EXCEPTION 'Unregistered runtime configuration epoch source' USING ERRCODE = '42501';
  END IF;
  source_scope := TG_ARGV[0];
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  -- WorkReadService reads this counter of hidden sessions directly. It configures nothing.
  IF source_table = 'tenant_settings'
    AND coalesce(old_row->>'key', new_row->>'key') = 'work.session_report'
    AND coalesce(new_row->>'key', old_row->>'key') = 'work.session_report' THEN
    RETURN NULL;
  END IF;
  -- The previous memory_subjects stamp included every profile-subject row version.
  -- Preserve even identical UPDATE invalidation, while ordinary object refs stay excluded.
  IF NOT (source_scope = 'user' AND source_table = 'object_ref')
    AND public.runtime_configuration_epoch_semantics_v1(source_table, source_scope, old_row)
    IS NOT DISTINCT FROM
    public.runtime_configuration_epoch_semantics_v1(source_table, source_scope, new_row) THEN
    RETURN NULL;
  END IF;
  IF source_scope = 'user' THEN
    IF NOT public.runtime_configuration_epoch_user_relevant_v1(source_table, old_row)
      AND NOT public.runtime_configuration_epoch_user_relevant_v1(source_table, new_row) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- Preserve both sides of a reparent or membership change. A missing parent during a
  -- cascade causes a global invalidation rather than retaining an unresolvable old entry.
  FOR source_row IN SELECT value FROM jsonb_array_elements(jsonb_build_array(old_row, new_row))
    WHERE value <> 'null'::jsonb
  LOOP
    found_tenant := false;
    IF source_table = 'agent_model_config' THEN
      SELECT owner.tenant_id INTO mapped_tenant FROM public.agent owner
        WHERE owner.id = (source_row->>'agent_id')::uuid;
      IF FOUND THEN
        PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, source_scope);
        found_tenant := true;
      END IF;
    ELSIF source_table = 'integration_secret' THEN
      SELECT account.tenant_id INTO mapped_tenant FROM public.integration_account account
        WHERE account.id = (source_row->>'integration_account_id')::uuid;
      IF FOUND THEN
        PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, source_scope);
        found_tenant := true;
      END IF;
    ELSIF source_table = 'user_preferences' THEN
      FOR mapped_tenant IN SELECT DISTINCT profile.tenant_id FROM public.user_profiles profile
        WHERE profile.user_id = (source_row->>'user_id')::uuid
      LOOP
        PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, source_scope);
        found_tenant := true;
      END LOOP;
    ELSE
      PERFORM public.runtime_configuration_epoch_advance_v1(
        (source_row->>'tenant_id')::uuid, source_scope);
      found_tenant := true;
    END IF;
    IF NOT found_tenant THEN
      PERFORM public.runtime_configuration_epoch_advance_v1(NULL, source_scope);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$function$;

-- A rule disappears when any of its sources is deleted, withheld from AI or made private. No column
-- list: object_ref_privacy_columns_v1 derives two of these columns in a BEFORE trigger, and
-- "UPDATE OF" only looks at the columns named in the statement.
CREATE TRIGGER runtime_configuration_epoch_user_withheld_v1
  AFTER UPDATE ON public.object_ref
  FOR EACH ROW WHEN (OLD.object_type NOT IN ('user', 'tenant') AND NEW.object_type NOT IN ('user', 'tenant')
    AND (OLD.deleted_at IS NULL, OLD.no_ai_usage, OLD.ai_context_enabled, OLD.visibility_scope, OLD.chat_visibility)
      IS DISTINCT FROM
      (NEW.deleted_at IS NULL, NEW.no_ai_usage, NEW.ai_context_enabled, NEW.visibility_scope, NEW.chat_visibility))
  EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');

-- Trashing one of three contested sides writes neither a head nor a transition.
CREATE TRIGGER runtime_configuration_epoch_user_v1
  AFTER INSERT OR UPDATE ON public.atomic_unit_trash
  FOR EACH ROW EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');

-- A shared thread made private again changes only chat_threads. Rules sourced from it stop being
-- readable for everyone but its owner.
CREATE TRIGGER runtime_configuration_epoch_user_access_v1
  AFTER UPDATE ON public.chat_threads
  FOR EACH ROW WHEN ((OLD.visibility, OLD.owner_user_id) IS DISTINCT FROM (NEW.visibility, NEW.owner_user_id))
  EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');

-- Hiding a unit from SARA writes only this marker.
CREATE TRIGGER runtime_configuration_epoch_user_v1
  AFTER INSERT OR DELETE ON public.atomic_unit_sara_hidden_v1
  FOR EACH ROW EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');
