-- Run as the cluster owner in one transaction on the S13 schema.
-- Remove the Core secret after reverting. This restores the pre-proof GUC path.
BEGIN;
SET LOCAL search_path = public, pg_catalog;
CREATE OR REPLACE FUNCTION public.app_current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS $function$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::UUID
$function$;

DO $restore$
DECLARE
  f record;
  p record;
  expr text;
  restored text;
  ddl text;
  col integer;
BEGIN
  FOR f IN SELECT pg_get_functiondef(oid) AS body FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('sara_email_sparse_candidate_lookup', 'sara_email_sparse_candidate_page_lookup',
                      'sara_email_sparse_candidate_page_tsquery', 'sara_asset_document_parent_candidate_page_lookup')
  LOOP
    EXECUTE replace(f.body, 'v_context_tenant := public.app_current_tenant_id();',
      $s$v_context_tenant := NULLIF(current_setting('app.tenant_id', true), '')::UUID;$s$);
  END LOOP;
  FOR p IN SELECT * FROM pg_policies
    WHERE schemaname = 'public' AND concat(qual,with_check) LIKE '% AS proof_%'
  LOOP
    ddl := '';
    FOR col IN 1..2 LOOP
      expr := CASE col WHEN 1 THEN p.qual ELSE p.with_check END;
      IF expr IS NULL THEN CONTINUE; END IF;
      restored := replace(expr, '( SELECT app_current_tenant_id() AS proof_tenant)', 'app_current_tenant_id()');
      restored := replace(restored,
        '((tenant_id IS NOT NULL) AND (app_is_platform_admin() OR (( SELECT app_current_tenant_id() AS proof_access) = tenant_id)))',
        'app_can_access_tenant(tenant_id)');
      IF strpos(restored, ' AS proof_access') > 0 OR strpos(restored, ' AS proof_tenant') > 0 THEN
        RAISE EXCEPTION 'Unexpected policy shape: %', restored;
      END IF;
      IF restored <> expr THEN
        ddl := ddl || CASE col WHEN 1 THEN ' USING (' ELSE ' WITH CHECK (' END || restored || ')';
      END IF;
    END LOOP;
    IF ddl <> '' THEN EXECUTE format('ALTER POLICY %I ON public.%I%s', p.policyname, p.tablename, ddl); END IF;
  END LOOP;
END
$restore$;

-- Original trigger and invalidation bodies. CREATE OR REPLACE preserves ACLs and owners.
CREATE OR REPLACE FUNCTION public.atomic_unit_blocked_use_ref_blocked_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  previous_tenant text;
BEGIN
  -- Exclusive against the shared lock of the use triggers: wait for running use writers of this
  -- reference, then read their committed uses in the statements below.
  PERFORM pg_advisory_xact_lock(1103, hashtext(NEW.id::text));
  -- The trigger row owns tenant scope (the definer's own select policies are tenant policies);
  -- restore the caller's setting afterwards, as atomic_unit_quote_lifecycle_clear_v1 does.
  previous_tenant := current_setting('app.tenant_id', true);
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'subject', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.subject_object_ref_id = NEW.id
  UNION ALL
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'scope', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.primary_scope_object_ref_id = NEW.id
  UNION ALL
  SELECT u.tenant_id, NEW.id, u.workspace_key, u.id, 'value', u.id FROM public.atomic_unit u
    WHERE u.tenant_id = NEW.tenant_id AND u.value_object_ref_id = NEW.id
  UNION ALL
  SELECT s.tenant_id, NEW.id, s.workspace_key, s.unit_id, 'derivation', s.id FROM public.atomic_unit_derivation_source s
    WHERE s.tenant_id = NEW.tenant_id AND s.source_object_ref_id = NEW.id
  UNION ALL
  SELECT e.tenant_id, NEW.id, e.workspace_key, e.unit_id, 'evidence', e.id FROM public.atomic_unit_evidence e
    WHERE e.tenant_id = NEW.tenant_id AND e.evidence_object_ref_id = NEW.id
  ON CONFLICT DO NOTHING;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    INSERT INTO public.atomic_unit_blocked_use_v1 (tenant_id, object_ref_id, workspace_key, unit_id, use_kind, use_id)
    VALUES (NEW.tenant_id, NEW.id, NULL, NULL, 'recheck', gen_random_uuid());
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RETURN NULL;
END;
$function$
;
CREATE OR REPLACE FUNCTION public.atomic_unit_quote_lifecycle_clear_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  target_unit uuid;
  previous_tenant text;
BEGIN
  -- The already-authorized trigger row owns tenant scope, including privileged source sync.
  -- Restore its caller's setting; this definer is never exposed as a callable mutation API.
  previous_tenant := current_setting('app.tenant_id', true);
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  IF TG_TABLE_NAME = 'object_ref' THEN
    UPDATE public.atomic_unit_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND evidence_object_ref_id = NEW.id
        AND quote_text IS NOT NULL;
    UPDATE public.atomic_unit_candidate_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND evidence_object_ref_id = NEW.id
        AND quote_text IS NOT NULL;
  ELSE
    target_unit := NEW.unit_id;
    UPDATE public.atomic_unit_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND workspace_key = NEW.workspace_key
        AND unit_id = target_unit AND quote_text IS NOT NULL;
    UPDATE public.atomic_unit_candidate_evidence AS evidence SET quote_text = NULL
      WHERE evidence.tenant_id = NEW.tenant_id AND evidence.workspace_key = NEW.workspace_key
        AND evidence.quote_text IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.atomic_unit_materialization_operation AS operation
          WHERE operation.tenant_id = evidence.tenant_id
            AND operation.workspace_key = evidence.workspace_key
            AND operation.candidate_id = evidence.candidate_id
            AND operation.candidate_created_at = evidence.candidate_created_at
            AND operation.unit_id = target_unit);
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RETURN NEW;
END;
$function$
;
CREATE OR REPLACE FUNCTION public.contact_overview_projection_invalidate_v1(p_tenant_id uuid, p_principal_id uuid DEFAULT NULL::uuid, p_contact_id uuid DEFAULT NULL::uuid, p_clear_payload boolean DEFAULT false)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  guard_name text;
  changed integer;
BEGIN
  IF p_tenant_id IS NULL
     OR pg_trigger_depth() = 0
     OR public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'contact overview invalidation requires a tenant-scoped source trigger'
      USING ERRCODE = '42501';
  END IF;
  guard_name := 'sara_contact_overview.k_' || md5(concat_ws(':',
    p_tenant_id::text, COALESCE(p_principal_id::text, '*'),
    COALESCE(p_contact_id::text, '*'), p_clear_payload::text));
  IF current_setting(guard_name, true) = '1' THEN RETURN 0; END IF;

  UPDATE public.contact_overview_projection projection
  SET account_ids = CASE WHEN p_clear_payload THEN '{}'::uuid[] ELSE projection.account_ids END,
      addresses = CASE WHEN p_clear_payload THEN '{}'::text[] ELSE projection.addresses END,
      scope_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.scope_json END,
      attention_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.attention_json END,
      traffic_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.traffic_json END,
      state = CASE
        WHEN p_clear_payload
          OR (projection.attention_json IS NULL AND projection.traffic_json IS NULL) THEN 'pending'
        ELSE 'rebuilding'
      END,
      revision = projection.revision + 1,
      requested_at = clock_timestamp(),
      generated_at = CASE WHEN p_clear_payload THEN NULL ELSE projection.generated_at END,
      next_refresh_at = CASE WHEN p_clear_payload THEN NULL ELSE projection.next_refresh_at END,
      error_code = NULL,
      updated_at = clock_timestamp()
  WHERE projection.tenant_id = p_tenant_id
    AND (p_principal_id IS NULL OR projection.principal_id = p_principal_id)
    AND (p_contact_id IS NULL OR projection.contact_id = p_contact_id);
  GET DIAGNOSTICS changed = ROW_COUNT;
  PERFORM set_config(guard_name, '1', true);
  RETURN changed;
END
$function$
;
CREATE OR REPLACE FUNCTION public.test_object_marker_dirty_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  target_tenant uuid;
  affected_tenants uuid[];
  previous_tenant text := current_setting('app.tenant_id',true);
BEGIN
  IF TG_OP='DELETE' THEN affected_tenants:=ARRAY[OLD.tenant_id];
  ELSIF TG_OP='INSERT' THEN affected_tenants:=ARRAY[NEW.tenant_id];
  ELSE affected_tenants:=ARRAY[OLD.tenant_id,NEW.tenant_id]; END IF;
  FOR target_tenant IN SELECT DISTINCT value FROM unnest(affected_tenants) AS valueset(value) LOOP
    PERFORM set_config('app.tenant_id',target_tenant::text,true);
    UPDATE public.lagebild_section s
      SET stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
      WHERE s.tenant_id=target_tenant AND (s.payload IS NOT NULL OR s.state<>'pending');
  END LOOP;
  PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);
  RETURN NULL;
END $function$
;
DROP FUNCTION public.issue_tenant_context_proof(text);
DROP TABLE public.tenant_context_proof_key;
DROP FUNCTION public.tenant_context_pad(text, integer);
COMMIT;
