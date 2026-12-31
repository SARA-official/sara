SET LOCAL lock_timeout = '2s';

-- Immutable links supplement an Atomic Unit's original subject; they never rewrite it.
CREATE TABLE public.atomic_unit_object_link (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  workspace_key uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
    CHECK (workspace_key = '00000000-0000-0000-0000-000000000000'),
  unit_id uuid NOT NULL,
  object_ref_id uuid,
  participant_email_norm text,
  role text NOT NULL CHECK (role IN ('author', 'about', 'participant', 'company', 'project', 'thread', 'email', 'attachment')),
  origin text NOT NULL CHECK (origin IN ('materialization', 'backfill', 'chat', 'relink', 'merge')),
  operation_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT atomic_unit_object_link_one_target CHECK (
    (object_ref_id IS NOT NULL)::integer + (participant_email_norm IS NOT NULL)::integer = 1
  ),
  CONSTRAINT atomic_unit_object_link_email_normalized CHECK (
    participant_email_norm IS NULL OR
    (participant_email_norm = lower(btrim(participant_email_norm)) AND participant_email_norm <> '')
  ),
  CONSTRAINT atomic_unit_object_link_unit_fk FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_object_link_object_fk FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
);
ALTER TABLE public.atomic_unit_object_link OWNER TO sara_migration_admin;
ALTER TABLE public.atomic_unit_object_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_object_link FORCE ROW LEVEL SECURITY;
CREATE POLICY atomic_unit_object_link_read ON public.atomic_unit_object_link
  FOR SELECT TO sara_app, service_role, sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id AND public.app_can_access_tenant(tenant_id)
    AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND (object_ref_id IS NULL OR EXISTS (
      SELECT 1 FROM public.object_ref AS target_ref
      WHERE target_ref.tenant_id = atomic_unit_object_link.tenant_id
        AND target_ref.id = atomic_unit_object_link.object_ref_id
        AND target_ref.no_ai_usage = FALSE
    )));
CREATE POLICY atomic_unit_object_link_append ON public.atomic_unit_object_link
  FOR INSERT TO sara_app, service_role, sara_migration_admin
  WITH CHECK (public.app_current_tenant_id() = tenant_id AND public.app_can_access_tenant(tenant_id)
    AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND (object_ref_id IS NULL OR public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)));
GRANT SELECT, INSERT ON public.atomic_unit_object_link TO sara_app, service_role;
REVOKE UPDATE, DELETE ON public.atomic_unit_object_link FROM sara_app, service_role;
CREATE UNIQUE INDEX atomic_unit_object_link_object_unique ON public.atomic_unit_object_link
  (tenant_id, workspace_key, unit_id, object_ref_id, role) WHERE object_ref_id IS NOT NULL;
CREATE UNIQUE INDEX atomic_unit_object_link_email_unique ON public.atomic_unit_object_link
  (tenant_id, workspace_key, unit_id, participant_email_norm, role) WHERE participant_email_norm IS NOT NULL;
CREATE INDEX atomic_unit_object_link_object ON public.atomic_unit_object_link (tenant_id, object_ref_id);
CREATE INDEX atomic_unit_object_link_unit ON public.atomic_unit_object_link (tenant_id, unit_id);
CREATE INDEX atomic_unit_object_link_email ON public.atomic_unit_object_link (tenant_id, participant_email_norm);
COMMENT ON TABLE public.atomic_unit_object_link IS
  'Schema V1 append-only Atomic Unit to object/address links. End of validity is a successor unit, never a link update.';
