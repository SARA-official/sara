-- H6: source mutations replace the per-request whole-tenant configuration digest.
-- Counters and hints commit with the source write. Hints only invalidate process memory.
-- Readers SUM the indexed tenant/global scope prefixes in one snapshot. Per-backend counters
-- reuse board_query_epoch_writer_counter: no new shared tenant hot row, and a late commit
-- cannot disappear as it would with sequence/MAX allocation. Backend counters are never pruned.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.runtime_configuration_epoch (
  scope_key text NOT NULL,
  backend_pid integer NOT NULL CHECK (backend_pid >= 0),
  tenant_id uuid REFERENCES public.tenant(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('config', 'user')),
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (scope_key, backend_pid),
  CHECK (scope_key = scope || ':' || coalesce(tenant_id::text, 'global'))
);
ALTER TABLE public.runtime_configuration_epoch OWNER TO sara_migration_admin;
ALTER TABLE public.runtime_configuration_epoch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.runtime_configuration_epoch FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.runtime_configuration_epoch
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.runtime_configuration_epoch TO sara_app;
CREATE POLICY runtime_configuration_epoch_owner_v1
  ON public.runtime_configuration_epoch FOR ALL TO sara_migration_admin
  USING (true) WITH CHECK (true);
CREATE POLICY runtime_configuration_epoch_tenant_read_v1
  ON public.runtime_configuration_epoch FOR SELECT TO sara_app
  USING (tenant_id IS NULL OR tenant_id = public.app_current_tenant_id());

-- No tenant backfill: an absent tenant counter is version zero. These two non-secret
-- platform counters also invalidate tenants which have never had a tenant-specific write.
INSERT INTO public.runtime_configuration_epoch(scope_key, backend_pid, tenant_id, scope)
VALUES ('config:global', 0, NULL, 'config'), ('user:global', 0, NULL, 'user');

CREATE FUNCTION public.runtime_configuration_epoch_advance_v1(
  p_tenant_id uuid, p_scope text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE counter_key text; guard_name text;
BEGIN
  IF pg_catalog.pg_trigger_depth() = 0 OR p_scope NOT IN ('config', 'user') THEN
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
      VALUES (counter_key, pg_catalog.pg_backend_pid(), p_tenant_id, p_scope, 1)
      ON CONFLICT (scope_key, backend_pid) DO UPDATE
      SET epoch = current_epoch.epoch + 1, updated_at = transaction_timestamp();
  EXCEPTION WHEN foreign_key_violation THEN
    -- A tenant deleted in this transaction has no remaining process entry to authorize.
    RETURN;
  END;
  PERFORM pg_catalog.set_config(guard_name, '1', true);
  PERFORM pg_catalog.pg_notify('sara_runtime_configuration_changed',
    pg_catalog.json_build_object('tenant_id', p_tenant_id, 'scope', p_scope)::text);
END;
$$;
ALTER FUNCTION public.runtime_configuration_epoch_advance_v1(uuid, text)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_advance_v1(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Only persisted fields used by the canonical loaders affect these counters. In particular,
-- using a credential and refreshing OAuth token material are not permission changes.
CREATE FUNCTION public.runtime_configuration_epoch_semantics_v1(
  p_table text, p_scope text, p_row jsonb
) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE projected jsonb;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN NULL; END IF;
  IF p_scope = 'config' THEN
    CASE p_table
      WHEN 'tenant_api_keys' THEN
        RETURN p_row - ARRAY['last_used_at', 'updated_at']::text[];
      WHEN 'integration_account' THEN
        RETURN p_row - ARRAY['updated_at', 'delta_cursor', 'last_full_sync_at',
          'last_delta_sync_at', 'next_sync_at', 'next_retry_at', 'processing_lease_until',
          'processing_lease_owner', 'processing_attempts', 'last_heartbeat_error']::text[];
      WHEN 'integration_secret' THEN
        projected := p_row - CASE WHEN p_row->>'secret_kind' = 'oauth2'
          THEN ARRAY['secret_ciphertext', 'expires_at', 'updated_at']::text[]
          ELSE ARRAY['updated_at']::text[] END;
        IF p_row->>'secret_kind' = 'oauth2' THEN
          projected := projected || jsonb_build_object('metadata',
            coalesce(p_row->'metadata', '{}'::jsonb) - 'token_material_revision');
        END IF;
        RETURN projected || jsonb_build_object('token_present',
          p_row->>'secret_ciphertext' IS NOT NULL AND btrim(p_row->>'secret_ciphertext') <> '');
      WHEN 'user_profiles' THEN
        RETURN jsonb_build_object('tenant_id', p_row->'tenant_id', 'user_id', p_row->'user_id');
      WHEN 'user_preferences' THEN
        -- This is read by AIModelRuntimeResolver.getStandardModel. Other preference data
        -- belongs to the user counter and must not evict the configuration cache.
        RETURN jsonb_build_object('user_id', p_row->'user_id', 'default_model', p_row->'default_model');
      WHEN 'agent' THEN
        -- agent_model_config is tenant-scoped through its owning agent.
        RETURN jsonb_build_object('id', p_row->'id', 'tenant_id', p_row->'tenant_id');
      ELSE RETURN p_row;
    END CASE;
  END IF;
  CASE p_table
    WHEN 'user_profiles' THEN
      RETURN jsonb_build_object('id', p_row->'id', 'tenant_id', p_row->'tenant_id',
        'user_id', p_row->'user_id', 'language', p_row->'language', 'role', p_row->'role');
    WHEN 'user_preferences' THEN
      RETURN jsonb_build_object('user_id', p_row->'user_id', 'ui_locale', p_row->'ui_locale',
        'time_zone', p_row#>'{additional_preferences,locale,time_zone}');
    WHEN 'object_wiki_admission_epoch' THEN
      RETURN jsonb_build_object('tenant_id', p_row->'tenant_id', 'epoch', p_row->'epoch');
    WHEN 'prepared_job' THEN
      IF coalesce(p_row->>'status', '') NOT IN ('pending', 'running', 'retry_scheduled') THEN
        RETURN NULL;
      END IF;
      RETURN jsonb_build_object('tenant_id', p_row->'tenant_id', 'object_ref_id', p_row->'object_ref_id',
        'active', true);
    WHEN 'atomic_unit_candidate' THEN
      IF coalesce(p_row->>'status', '') NOT IN ('pending', 'needs_review') THEN RETURN NULL; END IF;
      RETURN jsonb_build_object('tenant_id', p_row->'tenant_id',
        'subject_object_ref_id', p_row->'subject_object_ref_id', 'active', true);
    ELSE RETURN p_row;
  END CASE;
END;
$$;
ALTER FUNCTION public.runtime_configuration_epoch_semantics_v1(text, text, jsonb)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_semantics_v1(text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- The old user stamp only included user/tenant-subject memory. Keep document/mail
-- extraction off this row: otherwise the new counter itself would serialize background work.
CREATE FUNCTION public.runtime_configuration_epoch_user_subject_v1(p_tenant_id uuid, p_ref_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path = pg_catalog, public AS $$
  SELECT p_ref_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id = p_tenant_id
      AND ref.id = p_ref_id AND ref.object_type IN ('user', 'tenant'))
$$;
ALTER FUNCTION public.runtime_configuration_epoch_user_subject_v1(uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_user_subject_v1(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.runtime_configuration_epoch_user_unit_v1(p_tenant_id uuid, p_unit_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path = pg_catalog, public AS $$
  WITH profile_heads AS (
    SELECT head.current_unit_id, head.contradiction_group_id
    FROM public.atomic_unit_head head JOIN public.object_ref subject
      ON subject.tenant_id = head.tenant_id AND subject.id = head.subject_object_ref_id
    WHERE head.tenant_id = p_tenant_id AND subject.object_type IN ('user', 'tenant')
      AND head.exposure_state IN ('active', 'contested')
  ), participants AS (
    SELECT current_unit_id AS id FROM profile_heads WHERE current_unit_id IS NOT NULL
    UNION SELECT transition.unit_id FROM public.atomic_unit_transition transition
      WHERE transition.tenant_id = p_tenant_id AND transition.contradiction_group_id = ANY (
        ARRAY(SELECT contradiction_group_id FROM profile_heads WHERE contradiction_group_id IS NOT NULL))
  )
  SELECT p_unit_id IS NOT NULL AND (EXISTS (SELECT 1 FROM participants WHERE id = p_unit_id)
    OR EXISTS (SELECT 1 FROM public.atomic_unit_transition relation
      WHERE relation.tenant_id = p_tenant_id
        AND (relation.unit_id = p_unit_id OR relation.superseding_unit_id = p_unit_id)
        AND (relation.unit_id = ANY (ARRAY(SELECT id FROM participants))
          OR relation.superseding_unit_id = ANY (ARRAY(SELECT id FROM participants)))))
$$;
ALTER FUNCTION public.runtime_configuration_epoch_user_unit_v1(uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_user_unit_v1(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.runtime_configuration_epoch_user_relevant_v1(p_table text, p_row jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
DECLARE row_tenant uuid := (p_row->>'tenant_id')::uuid;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN false; END IF;
  CASE p_table
    WHEN 'object_ref' THEN
      -- Inspect OLD as well: a deleted profile subject is no longer queryable.
      RETURN p_row->>'object_type' IN ('user', 'tenant');
    WHEN 'atomic_unit_head', 'atomic_unit', 'atomic_unit_candidate' THEN
      IF public.runtime_configuration_epoch_user_subject_v1(row_tenant,
        (p_row->>'subject_object_ref_id')::uuid) THEN RETURN true; END IF;
      RETURN p_table = 'atomic_unit' AND public.runtime_configuration_epoch_user_unit_v1(
        row_tenant, (p_row->>'id')::uuid);
    WHEN 'atomic_unit_transition' THEN
      RETURN public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'unit_id')::uuid)
        OR public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'superseding_unit_id')::uuid)
        OR EXISTS (SELECT 1 FROM public.atomic_unit_head head
          JOIN public.object_ref subject ON subject.tenant_id = head.tenant_id
            AND subject.id = head.subject_object_ref_id
          WHERE head.tenant_id = row_tenant AND subject.object_type IN ('user', 'tenant')
            AND head.exposure_state = 'contested'
            AND head.contradiction_group_id = (p_row->>'contradiction_group_id')::uuid);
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
    ELSE RETURN true; -- Explicit membership/profile/privacy sources, never inferred table names.
  END CASE;
END;
$$;
ALTER FUNCTION public.runtime_configuration_epoch_user_relevant_v1(text, jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_user_relevant_v1(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.runtime_configuration_epoch_requirement_flags_v1(p_row jsonb)
RETURNS boolean[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT ARRAY[
    coalesce((p_row->>'is_current')::boolean, false) AND coalesce(p_row->>'state', '')
      IN ('pending','waiting_dependency','running','retry_scheduled','stale','blocked_policy','blocked_unavailable'),
    coalesce((p_row->>'is_current')::boolean, false) AND coalesce(p_row->>'retry_status', '') IN ('eligible','scheduled'),
    coalesce((p_row->>'is_current')::boolean, false) AND (
      coalesce(p_row->>'freshness_status', '') IN ('stale','expired') OR coalesce(p_row->>'state', '') = 'stale'
      OR coalesce(p_row->>'readiness_status', '') = 'stale'),
    coalesce((p_row->>'is_current')::boolean, false) AND p_row->>'source_version' IS NULL
  ]
$$;
ALTER FUNCTION public.runtime_configuration_epoch_requirement_flags_v1(jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_requirement_flags_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.runtime_configuration_epoch_source_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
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
      -- The old user stamp includes four tenant-wide completeness EXISTS values. A qualifier
      -- change may change one, even for a document. Never infer that another concurrent row
      -- keeps the aggregate true: two last rows can complete together. Conservatively bump
      -- the backend-owned counter without taking a shared tenant lock.
      IF TG_TABLE_NAME <> 'prepared_object_requirement' THEN RETURN NULL; END IF;
      IF public.runtime_configuration_epoch_requirement_flags_v1(old_row)
        IS NOT DISTINCT FROM public.runtime_configuration_epoch_requirement_flags_v1(new_row) THEN
        RETURN NULL;
      END IF;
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
$$;
ALTER FUNCTION public.runtime_configuration_epoch_source_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.runtime_configuration_epoch_source_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

DO $$
DECLARE source_name text;
BEGIN
  FOREACH source_name IN ARRAY ARRAY[
    'tenant_settings', 'ai_runtime_profile', 'ai_runtime_profile_binding',
    'provider_endpoint_policy', 'user_roles', 'model_capability_observation',
    'uconnector_connection', 'uconnector_resource', 'uconnector_resource_activation',
    'uconnector_hat_assignment', 'uconnector_operation_binding', 'uconnector_field_map',
    'uconnector_sync_profile', 'mailbox_identity_profile', 'tool_broker_capability_rollout_decision',
    'prompt_profiles', 'system_prompts', 'uconnector_discovery_run', 'integration_oauth_client_config',
    'tenant_api_keys', 'agent_model_config', 'agent', 'ai_pricing_version',
    'integration_secret', 'integration_account', 'connector_definition_revision', 'tool_catalog',
    'user_profiles', 'user_preferences'
  ] LOOP
    EXECUTE format('CREATE TRIGGER runtime_configuration_epoch_config_v1 '
      'AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW '
      'EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1(''config'')', source_name);
  END LOOP;
  FOREACH source_name IN ARRAY ARRAY[
    'user_roles', 'user_profiles', 'user_preferences', 'object_ref', 'object_wiki_admission_epoch',
    'atomic_unit_head', 'atomic_unit', 'atomic_unit_transition', 'atomic_unit_assessment',
    'atomic_unit_derivation_source', 'atomic_unit_evidence', 'atomic_unit_candidate',
    'prepared_object_requirement', 'prepared_retrieval_index_state', 'prepared_job',
    'prepared_object_relation_candidate'
  ] LOOP
    EXECUTE format('CREATE TRIGGER runtime_configuration_epoch_user_v1 '
      'AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW '
      'EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1(''user'')', source_name);
  END LOOP;
END;
$$;
