-- A revision describes a workspace, never an authorization decision.
-- Readers still admit units under their own RLS and must invalidate at the
-- validity boundary even if no transaction has written since the last read.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.knowledge_delivery_revision (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  source_revision bigint NOT NULL DEFAULT 1,
  policy_revision bigint NOT NULL DEFAULT 1,
  index_revision bigint NOT NULL DEFAULT 1,
  format_version integer NOT NULL DEFAULT 1,
  next_validity_change_at timestamptz,
  PRIMARY KEY (tenant_id, workspace_key)
);
ALTER TABLE public.knowledge_delivery_revision OWNER TO sara_migration_admin;
ALTER TABLE public.knowledge_delivery_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_delivery_revision FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_delivery_revision FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.knowledge_delivery_revision TO sara_app;
CREATE POLICY sara_app_knowledge_delivery_select ON public.knowledge_delivery_revision
  FOR SELECT TO sara_app USING (tenant_id = (SELECT public.app_current_tenant_id()));
CREATE POLICY knowledge_delivery_maintenance ON public.knowledge_delivery_revision
  TO sara_migration_admin USING (true) WITH CHECK (true);

-- Only the initial seed and the removal or passage of a known boundary need
-- a fresh minimum. Normal inserts merge their own dates into the locked row.
CREATE FUNCTION public.knowledge_delivery_next_validity(target_workspace uuid)
RETURNS timestamptz LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $validity$
  SELECT least(min(valid_from) FILTER (WHERE valid_from > statement_timestamp()),
               min(valid_until) FILTER (WHERE valid_until > statement_timestamp()))
  FROM public.atomic_unit
  WHERE tenant_id = public.app_current_tenant_id() AND workspace_key = target_workspace
$validity$;
REVOKE ALL ON FUNCTION public.knowledge_delivery_next_validity(uuid)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE FUNCTION public.knowledge_delivery_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $changed$
DECLARE
  -- atomic_unit_workspace_check fixes the workspace for tenant-wide inputs.
  workspace constant uuid := '00000000-0000-0000-0000-000000000000';
  tenant_column text := CASE WHEN TG_TABLE_NAME = 'tenant' THEN 'id' ELSE 'tenant_id' END;
  previous_tenant text := current_setting('app.tenant_id', true);
  changes text;
  affected record;
  boundary timestamptz;
  incoming timestamptz;
  refresh boolean;
BEGIN
  -- Both sides of a transfer must invalidate. Transition relations contain
  -- only rows actually written, including the two arms of an upsert.
  IF TG_OP = 'INSERT' THEN
    changes := format('SELECT DISTINCT %I AS tenant_id, true AS policy FROM new_rows', tenant_column);
  ELSIF TG_OP = 'DELETE' THEN
    changes := format('SELECT DISTINCT %I AS tenant_id, true AS policy FROM old_rows', tenant_column);
  ELSIF TG_TABLE_NAME = 'object_ref' THEN
    changes := $refs$
      SELECT scope.tenant_id, bool_or(
        (o.tenant_id, o.id, o.workspace_id, o.no_ai_usage, o.deleted_at, o.visibility_scope,
         o.privacy_flags, o.owner_user_id, o.creator_user_id, o.active_hat_id, o.source_account_id,
         o.object_type, o.object_id, o.chat_visibility, o.ai_context_enabled, o.work_capture_owner_id)
        IS DISTINCT FROM
        (n.tenant_id, n.id, n.workspace_id, n.no_ai_usage, n.deleted_at, n.visibility_scope,
         n.privacy_flags, n.owner_user_id, n.creator_user_id, n.active_hat_id, n.source_account_id,
         n.object_type, n.object_id, n.chat_visibility, n.ai_context_enabled, n.work_capture_owner_id)
      ) AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id), (n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL GROUP BY scope.tenant_id
    $refs$;
  ELSIF TG_TABLE_NAME IN ('chat_threads', 'user_profiles') THEN
    -- A transcript append or a login timestamp alone changes no admission.
    changes := format($access$
      SELECT DISTINCT scope.tenant_id, true AS policy
      FROM old_rows o FULL JOIN new_rows n USING (id)
      CROSS JOIN LATERAL (VALUES (o.tenant_id), (n.tenant_id)) scope(tenant_id)
      WHERE scope.tenant_id IS NOT NULL AND (%s)
    $access$, CASE WHEN TG_TABLE_NAME = 'chat_threads' THEN
      '(o.id,o.tenant_id,o.owner_user_id,o.visibility,o.is_archived) IS DISTINCT FROM
       (n.id,n.tenant_id,n.owner_user_id,n.visibility,n.is_archived)'
    ELSE
      '(o.id,o.tenant_id,o.user_id,o.role,o.is_active) IS DISTINCT FROM
       (n.id,n.tenant_id,n.user_id,n.role,n.is_active)'
    END);
  ELSE
    changes := format('SELECT %1$I AS tenant_id, true AS policy FROM old_rows
                       UNION SELECT %1$I, true FROM new_rows', tenant_column);
  END IF;

  FOR affected IN EXECUTE changes || ' ORDER BY tenant_id' LOOP
    incoming := NULL;
    IF TG_TABLE_NAME = 'atomic_unit' AND TG_OP <> 'DELETE' THEN
      SELECT least(min(valid_from) FILTER (WHERE valid_from > statement_timestamp()),
                   min(valid_until) FILTER (WHERE valid_until > statement_timestamp()))
        INTO incoming FROM new_rows WHERE tenant_id = affected.tenant_id;
    END IF;

    -- The v4 lexeme and search_tsv row writes finish before this statement
    -- trigger and roll back with it. Never bridge a gap or a format change.
    INSERT INTO public.knowledge_delivery_revision AS r
      (tenant_id, workspace_key, next_validity_change_at)
    VALUES (affected.tenant_id, workspace, incoming)
    ON CONFLICT (tenant_id, workspace_key) DO UPDATE SET
      source_revision = r.source_revision + 1,
      index_revision = CASE
        WHEN r.format_version = 1 AND r.index_revision = r.source_revision
          THEN r.index_revision + 1
        ELSE r.index_revision
      END,
      policy_revision = r.policy_revision + (affected.policy OR
        coalesce(r.next_validity_change_at <= statement_timestamp(), false))::integer,
      next_validity_change_at = least(r.next_validity_change_at, excluded.next_validity_change_at)
    RETURNING next_validity_change_at INTO boundary;

    refresh := boundary <= statement_timestamp();
    IF boundary IS NOT NULL AND TG_TABLE_NAME = 'atomic_unit' AND TG_OP <> 'INSERT' THEN
      refresh := refresh OR EXISTS (
        SELECT FROM old_rows WHERE tenant_id = affected.tenant_id AND boundary IN (valid_from, valid_until)
      );
    END IF;
    IF refresh THEN
      PERFORM set_config('app.tenant_id', affected.tenant_id::text, true);
      UPDATE public.knowledge_delivery_revision
      SET next_validity_change_at = public.knowledge_delivery_next_validity(workspace)
      WHERE tenant_id = affected.tenant_id AND workspace_key = workspace;
      PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
    END IF;
  END LOOP;
  RETURN NULL;
END
$changed$;
REVOKE ALL ON FUNCTION public.knowledge_delivery_changed()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

DO $triggers$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'atomic_unit', 'atomic_unit_derivation_source', 'atomic_unit_evidence', 'object_ref',
    'atomic_unit_head', 'atomic_unit_transition', 'atomic_unit_assessment', 'atomic_unit_trash',
    'atomic_unit_supersession_note', 'atomic_unit_object_link',
    'tenant', 'user_roles', 'user_profiles', 'chat_threads'
  ] LOOP
    EXECUTE format('CREATE TRIGGER knowledge_delivery_insert AFTER INSERT ON public.%I
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.knowledge_delivery_changed()', relation_name);
    EXECUTE format('CREATE TRIGGER knowledge_delivery_update AFTER UPDATE ON public.%I
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.knowledge_delivery_changed()', relation_name);
    EXECUTE format('CREATE TRIGGER knowledge_delivery_delete AFTER DELETE ON public.%I
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
      EXECUTE FUNCTION public.knowledge_delivery_changed()', relation_name);
  END LOOP;
END
$triggers$;

-- Install triggers before seeding. Use the existing search population role
-- only for tenant discovery, then the existing tenant-scoped AU read policy.
DO $seed$
DECLARE
  tenant_ids uuid[];
  target_tenant uuid;
  previous_tenant text := current_setting('app.tenant_id', true);
BEGIN
  SET LOCAL ROLE sara_rls_definer;
  SELECT array_agg(DISTINCT tenant_id) INTO tenant_ids FROM public.atomic_unit;
  SET LOCAL ROLE sara_migration_admin;
  FOREACH target_tenant IN ARRAY coalesce(tenant_ids, ARRAY[]::uuid[]) LOOP
    PERFORM set_config('app.tenant_id', target_tenant::text, true);
    INSERT INTO public.knowledge_delivery_revision (tenant_id, workspace_key, next_validity_change_at)
    SELECT target_tenant, workspace_key, public.knowledge_delivery_next_validity(workspace_key)
    FROM (SELECT DISTINCT workspace_key FROM public.atomic_unit WHERE tenant_id = target_tenant) scopes;
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
END
$seed$;
