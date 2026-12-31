-- New knowledge about another topic no longer reloads a chat's rules.
-- A chat compared the counter "user". That counter also moves for every fact about any chat, because
-- another reader caches those facts. The chat start reads no such fact. It now compares "instruction",
-- which moves with "user" except for facts whose subject is neither a user nor the tenant. Withheld,
-- deleted or trashed sources, access, roles, rules, terms and preferences move both.
-- "user" itself is unchanged, so running workers and an earlier release keep working.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- Facts about the user or the tenant stay in: open candidates and heads of that subject, whatever their
-- label, decide whether its preferences count as completely read.
CREATE FUNCTION public.runtime_configuration_epoch_rule_subject_v1(
  p_tenant_id uuid, p_ref_id uuid, p_label_key text
) RETURNS boolean
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  SELECT p_ref_id IS NOT NULL AND (p_label_key IN ('chat.stable_constraint', 'chat.terminology')
    OR EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id = p_tenant_id AND ref.id = p_ref_id
      AND ref.object_type IN ('user', 'tenant')))
$$;

CREATE FUNCTION public.runtime_configuration_epoch_instruction_relevant_v1(p_table text, p_row jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE row_tenant uuid := (p_row->>'tenant_id')::uuid;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN false; END IF;
  CASE
    WHEN p_table IN ('atomic_unit_head', 'atomic_unit', 'atomic_unit_candidate') THEN
      RETURN public.runtime_configuration_epoch_rule_subject_v1(row_tenant,
        (p_row->>'subject_object_ref_id')::uuid, p_row->>'label_key');
    WHEN p_table IN ('atomic_unit_transition', 'atomic_unit_assessment', 'atomic_unit_derivation_source',
      'atomic_unit_evidence') THEN
      RETURN EXISTS (SELECT 1 FROM public.atomic_unit unit
        WHERE unit.tenant_id = row_tenant AND unit.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
          AND unit.id IN ((p_row->>'unit_id')::uuid, (p_row->>'superseding_unit_id')::uuid)
          AND public.runtime_configuration_epoch_rule_subject_v1(
            unit.tenant_id, unit.subject_object_ref_id, unit.label_key));
    ELSE RETURN public.runtime_configuration_epoch_user_relevant_v1(p_table, p_row);
  END CASE;
END;
$function$;

ALTER FUNCTION public.runtime_configuration_epoch_rule_subject_v1(uuid, uuid, text) OWNER TO sara_migration_admin;
ALTER FUNCTION public.runtime_configuration_epoch_instruction_relevant_v1(text, jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_rule_subject_v1(uuid, uuid, text),
  public.runtime_configuration_epoch_instruction_relevant_v1(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_advance_v1(p_tenant_id uuid, p_scope text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE counter_key text; guard_name text;
BEGIN
  IF pg_catalog.pg_trigger_depth() = 0 OR p_scope NOT IN ('config', 'user', 'instruction') THEN
    RAISE EXCEPTION 'Runtime configuration epochs require a registered source trigger'
      USING ERRCODE = '42501';
  END IF;
  counter_key := p_scope || ':' || coalesce(p_tenant_id::text, 'global');
  guard_name := 'sara_runtime_epoch.' || p_scope || '_' ||
    coalesce(pg_catalog.replace(p_tenant_id::text, '-', ''), 'global');
  -- SET LOCAL rolls back with a savepoint, as does its counter increment. Multiple source
  -- writes in one transaction need one committed invalidation, not one hot-row update each.
  IF pg_catalog.current_setting(guard_name, true) = '1' THEN RETURN; END IF;
  BEGIN
    INSERT INTO public.runtime_configuration_epoch AS current_epoch
      (scope_key, backend_pid, tenant_id, scope, epoch)
      VALUES (counter_key, 2000000000 + (pg_catalog.pg_backend_pid() % 256), p_tenant_id, p_scope, 1)
      ON CONFLICT (scope_key, backend_pid) DO UPDATE
      SET epoch = current_epoch.epoch + 1, updated_at = transaction_timestamp();
  EXCEPTION WHEN foreign_key_violation THEN
    -- A tenant deleted in this transaction has no remaining process entry to authorize.
    RETURN;
  END;
  PERFORM pg_catalog.set_config(guard_name, '1', true);
  -- 'user' moves in the same transaction and wakes every reader that needs waking.
  IF p_scope = 'instruction' THEN RETURN; END IF;
  PERFORM pg_catalog.pg_notify('sara_runtime_configuration_changed',
    pg_catalog.json_build_object('tenant_id', p_tenant_id, 'scope', p_scope)::text);
END;
$function$;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_source_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE old_row jsonb; new_row jsonb; source_row jsonb; source_scope text; counters text[]; counter text;
  mapped_tenant uuid; found_tenant boolean;
  -- A row trigger on a partition reports the partition. The rules below name the parent table.
  source_table text := coalesce((SELECT relname FROM pg_catalog.pg_class
    WHERE oid = pg_catalog.pg_partition_root(TG_RELID)), TG_TABLE_NAME);
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_NARGS <> 1 OR TG_ARGV[0] NOT IN ('config', 'user') THEN
    RAISE EXCEPTION 'Unregistered runtime configuration epoch source' USING ERRCODE = '42501';
  END IF;
  source_scope := TG_ARGV[0];
  counters := ARRAY[source_scope];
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
    IF public.runtime_configuration_epoch_instruction_relevant_v1(source_table, old_row)
      OR public.runtime_configuration_epoch_instruction_relevant_v1(source_table, new_row) THEN
      counters := ARRAY['user', 'instruction'];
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
        FOREACH counter IN ARRAY counters LOOP PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, counter); END LOOP;
        found_tenant := true;
      END IF;
    ELSIF source_table = 'integration_secret' THEN
      SELECT account.tenant_id INTO mapped_tenant FROM public.integration_account account
        WHERE account.id = (source_row->>'integration_account_id')::uuid;
      IF FOUND THEN
        FOREACH counter IN ARRAY counters LOOP PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, counter); END LOOP;
        found_tenant := true;
      END IF;
    ELSIF source_table = 'user_preferences' THEN
      FOR mapped_tenant IN SELECT DISTINCT profile.tenant_id FROM public.user_profiles profile
        WHERE profile.user_id = (source_row->>'user_id')::uuid
      LOOP
        FOREACH counter IN ARRAY counters LOOP PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, counter); END LOOP;
        found_tenant := true;
      END LOOP;
    ELSE
      FOREACH counter IN ARRAY counters LOOP
        PERFORM public.runtime_configuration_epoch_advance_v1((source_row->>'tenant_id')::uuid, counter);
      END LOOP;
      found_tenant := true;
    END IF;
    IF NOT found_tenant THEN
      FOREACH counter IN ARRAY counters LOOP PERFORM public.runtime_configuration_epoch_advance_v1(NULL, counter); END LOOP;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$function$;

-- Last, because this lock stops every writer of a counter until the commit. A busy table is tried again
-- instead of failing the whole run; nothing else is locked while waiting.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      ALTER TABLE public.runtime_configuration_epoch
        DROP CONSTRAINT runtime_configuration_epoch_scope_check,
        ADD CONSTRAINT runtime_configuration_epoch_scope_check CHECK (scope IN ('config', 'user', 'instruction'));
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(1);
    END;
  END LOOP;
END
$$;

-- Like the first two: a chat refuses to start where this counter does not exist.
INSERT INTO public.runtime_configuration_epoch (scope_key, backend_pid, tenant_id, scope)
VALUES ('instruction:global', 0, NULL, 'instruction');
