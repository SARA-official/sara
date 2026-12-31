CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_source_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE old_row jsonb; new_row jsonb; source_row jsonb; source_scope text;
  mapped_tenant uuid; found_tenant boolean;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_NARGS <> 1 OR TG_ARGV[0] NOT IN ('config', 'user') THEN
    RAISE EXCEPTION 'Unregistered runtime configuration epoch source' USING ERRCODE = '42501';
  END IF;
  source_scope := TG_ARGV[0];
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  -- The previous memory_subjects stamp included every profile-subject row version.
  -- Preserve even identical UPDATE invalidation, while ordinary object refs stay excluded.
  IF NOT (source_scope = 'user' AND TG_TABLE_NAME = 'object_ref')
    AND public.runtime_configuration_epoch_semantics_v1(TG_TABLE_NAME, source_scope, old_row)
    IS NOT DISTINCT FROM
    public.runtime_configuration_epoch_semantics_v1(TG_TABLE_NAME, source_scope, new_row) THEN
    RETURN NULL;
  END IF;
  IF source_scope = 'user' THEN
    IF NOT public.runtime_configuration_epoch_user_relevant_v1(TG_TABLE_NAME, old_row)
      AND NOT public.runtime_configuration_epoch_user_relevant_v1(TG_TABLE_NAME, new_row) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- Preserve both sides of a reparent or membership change. A missing parent during a
  -- cascade causes a global invalidation rather than retaining an unresolvable old entry.
  FOR source_row IN SELECT value FROM jsonb_array_elements(jsonb_build_array(old_row, new_row))
    WHERE value <> 'null'::jsonb
  LOOP
    found_tenant := false;
    IF TG_TABLE_NAME = 'agent_model_config' THEN
      SELECT owner.tenant_id INTO mapped_tenant FROM public.agent owner
        WHERE owner.id = (source_row->>'agent_id')::uuid;
      IF FOUND THEN
        PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, source_scope);
        found_tenant := true;
      END IF;
    ELSIF TG_TABLE_NAME = 'integration_secret' THEN
      SELECT account.tenant_id INTO mapped_tenant FROM public.integration_account account
        WHERE account.id = (source_row->>'integration_account_id')::uuid;
      IF FOUND THEN
        PERFORM public.runtime_configuration_epoch_advance_v1(mapped_tenant, source_scope);
        found_tenant := true;
      END IF;
    ELSIF TG_TABLE_NAME = 'user_preferences' THEN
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
