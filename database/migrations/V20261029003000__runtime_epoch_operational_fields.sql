-- Night B5: configuration epochs must not advance for observations/health probes.
-- No data rewrite/backfill, no grants/RLS/policies changed, no trigger privilege widening.
-- All source INSERT/DELETE and real credential/endpoint/read/write/lifecycle changes
-- on uconnector_connection still invalidate through the existing guarded trigger.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_semantics_v1(
  p_table text, p_scope text, p_row jsonb
) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE projected jsonb;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN NULL; END IF;
  IF p_scope = 'config' THEN
    CASE p_table
      WHEN 'model_capability_observation' THEN
        -- An observed provider result is runtime data, not a model/endpoint policy edit.
        RETURN NULL;
      WHEN 'uconnector_connection' THEN
        -- Health/auth verification is read fresh at the actual connector boundary.
        -- Keep credentials, endpoint/config fingerprints and read/write authorization
        -- revisions, plus every unknown/future field, in the invalidation projection.
        projected := p_row - ARRAY[
          'updated_at', 'updated_by', 'status_message', 'last_tested_at',
          'last_discovered_at', 'last_error_json', 'health_checked_at',
          'health_probe_json', 'health_error_json', 'auth_state',
          'auth_verified_revision', 'auth_verified_config_fingerprint',
          'auth_verified_at', 'auth_stale_at'
        ]::text[];
        -- Pausing/draft is an explicit lifecycle change. Only the known
        -- connected/error health transition is operational; future states invalidate.
        RETURN projected || jsonb_build_object('status',
          CASE WHEN p_row->>'status' IN ('connected', 'error')
            THEN to_jsonb('operational'::text)
            ELSE p_row->'status' END);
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

-- No trigger execution at all for the operational observation feed. The explicit
-- NULL projection above also prevents reattaching the old config trigger from
-- accidentally converting observations into configuration edits.
DROP TRIGGER IF EXISTS runtime_configuration_epoch_config_v1
  ON public.model_capability_observation;
