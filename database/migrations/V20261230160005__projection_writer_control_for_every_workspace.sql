-- SARA could write the summary of a contact but not store it. The fence in front of
-- ai_knowledge_record refuses a workspace without a control row for the object family, and nothing created
-- these rows. Only the workspaces of 2026-07-15 had any. Every workspace now has one row per family that
-- KnowledgeGenerationService writes (SupportedKnowledgeEntityType), in the stage each family starts in.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL lock_timeout = '2s';

-- The table forces row security for its owner too. The owner may add starting rows and nothing else.
CREATE POLICY projection_writer_control_start ON public.atomic_unit_projection_writer_control
  FOR INSERT TO sara_migration_admin WITH CHECK (stage = 'legacy_primary' AND control_version = 1);

-- Runs beside release_own_statement_withdrawal_v1 in the transaction that creates the workspace, with the same guards.
CREATE FUNCTION public.start_projection_writer_control_v1(p_tenant_id uuid, p_families text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $start$
DECLARE started integer;
BEGIN
  -- Compares the login, so no session setting and no ordinary application connection passes.
  IF NOT public.app_is_platform_admin() THEN
    RAISE EXCEPTION 'PROJECTION_WRITER_CONTROL_PLATFORM_ONLY' USING ERRCODE = '42501';
  END IF;
  -- Visible through tenant_in_creation_read only while the workspace is being created.
  IF NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = p_tenant_id AND status = 'provisioning') THEN
    RAISE EXCEPTION 'PROJECTION_WRITER_CONTROL_NEW_TENANT_ONLY' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.atomic_unit_projection_writer_control
    (tenant_id, object_family, capability_id, capability_version, decision_id, decision_revision, reason)
  SELECT p_tenant_id, family, 'atomic-units.compatibility.' || family, '1.0.0', gen_random_uuid(),
    'legacy-baseline-1', 'NEW_WORKSPACE_BASELINE'
  FROM (SELECT DISTINCT unnest(p_families) AS family) AS families;
  GET DIAGNOSTICS started = ROW_COUNT;
  RETURN started;
END
$start$;
REVOKE ALL ON FUNCTION public.start_projection_writer_control_v1(uuid, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_projection_writer_control_v1(uuid, text[]) TO sara_app;

-- Every workspace that exists, also one that nobody has used yet: it is never created again, so it would
-- never get the rows. Rows that exist keep their stage. Row security is lifted for this one write.
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_projection_writer_control NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.atomic_unit_projection_writer_control
  (tenant_id, object_family, capability_id, capability_version, decision_id, decision_revision, reason)
SELECT t.id, family, 'atomic-units.compatibility.' || family, '1.0.0', gen_random_uuid(),
  'legacy-baseline-1', 'EXISTING_WORKSPACE_BASELINE'
FROM public.tenant AS t
CROSS JOIN unnest(ARRAY['contact', 'external_contact', 'company', 'hat', 'initiative', 'task', 'calendar_event', 'note',
  'asset', 'email_message', 'email_thread', 'communication_cohort', 'communication_workstream', 'knowledge_fragment']) AS family
ON CONFLICT DO NOTHING;
ALTER TABLE public.atomic_unit_projection_writer_control FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;
