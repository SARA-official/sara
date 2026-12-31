-- W04-A1: tenant labels, personal preferences, frozen selections and durable bulk outcomes.
-- public.contact and the semantic person.tags groups are deliberately untouched.
CREATE TABLE public.contact_label (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  name_norm text NOT NULL CHECK (name_norm = lower(btrim(name))),
  color_key text NOT NULL CHECK (color_key IN ('slate','blue','cyan','green','amber','orange','red','purple','pink')),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  record_version integer NOT NULL DEFAULT 1 CHECK (record_version > 0),
  archived_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX contact_label_active_name_key ON public.contact_label (tenant_id, name_norm)
  WHERE archived_at IS NULL;
CREATE INDEX contact_label_order_idx ON public.contact_label (tenant_id, archived_at, sort_order, id);

CREATE TABLE public.contact_label_membership (
  tenant_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  label_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('manual', 'bulk')),
  actor_id uuid NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, contact_id, label_id),
  FOREIGN KEY (contact_id, tenant_id) REFERENCES public.person(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, label_id) REFERENCES public.contact_label(tenant_id, id)
);
CREATE INDEX contact_label_membership_label_idx ON public.contact_label_membership (tenant_id, label_id, contact_id);

CREATE TABLE public.contact_favourite (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  is_favourite boolean NOT NULL,
  record_version integer NOT NULL DEFAULT 1 CHECK (record_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, contact_id),
  FOREIGN KEY (contact_id, tenant_id) REFERENCES public.person(id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX contact_favourite_read_idx ON public.contact_favourite (tenant_id, user_id, contact_id)
  WHERE is_favourite;

CREATE TABLE public.contact_view_preference (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  quiet_after_days integer NOT NULL DEFAULT 90 CHECK (quiet_after_days BETWEEN 14 AND 365),
  view_mode text NOT NULL DEFAULT 'list' CHECK (view_mode IN ('list', 'grid')),
  column_set jsonb NOT NULL DEFAULT '["name","company","last_contact"]'::jsonb,
  sort_key text NOT NULL DEFAULT 'name' CHECK (sort_key IN ('name','updated','last_contact')),
  group_key text NOT NULL DEFAULT 'none' CHECK (group_key IN ('none','alphabetical','activity_age','company')),
  page_size integer NOT NULL DEFAULT 25 CHECK (page_size IN (25,50,100)),
  rail_state text NOT NULL DEFAULT 'expanded' CHECK (rail_state IN ('expanded','collapsed')),
  record_version integer NOT NULL DEFAULT 1 CHECK (record_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  CHECK (jsonb_typeof(column_set) = 'array')
);

CREATE TABLE public.contact_selection_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  query_hash text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('current_page','entire_query')),
  target_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '1 hour'),
  UNIQUE (tenant_id, user_id, request_key),
  UNIQUE (tenant_id, id)
);
CREATE TABLE public.contact_selection_target (
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id, contact_id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES public.contact_selection_snapshot(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_selection_target_contact_idx ON public.contact_selection_target (tenant_id, contact_id);
-- Keep the frozen ID after a later contact deletion so the job can record a
-- missing outcome. Validate tenant ownership when the target is first frozen.
CREATE FUNCTION public.contact_selection_target_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.person p
    WHERE p.id = NEW.contact_id AND p.tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'selection target scope mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.contact_selection_target_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_selection_target_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER contact_selection_target_guard BEFORE INSERT OR UPDATE
  ON public.contact_selection_target FOR EACH ROW EXECUTE FUNCTION public.contact_selection_target_guard();

CREATE TABLE public.contact_bulk_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  snapshot_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('label_add','label_remove','favourite_set')),
  label_id uuid,
  favourite_value boolean,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','complete')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, request_key),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES public.contact_selection_snapshot(tenant_id, id),
  FOREIGN KEY (tenant_id, label_id) REFERENCES public.contact_label(tenant_id, id),
  CHECK ((operation = 'favourite_set' AND label_id IS NULL AND favourite_value IS NOT NULL)
    OR (operation IN ('label_add','label_remove') AND label_id IS NOT NULL AND favourite_value IS NULL))
);
CREATE TABLE public.contact_bulk_outcome (
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('applied','unchanged','forbidden','missing','failed')),
  reason_code text,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job_id, contact_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES public.contact_bulk_job(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.contact_label OWNER TO sara_migration_admin;
ALTER TABLE public.contact_label_membership OWNER TO sara_migration_admin;
ALTER TABLE public.contact_favourite OWNER TO sara_migration_admin;
ALTER TABLE public.contact_view_preference OWNER TO sara_migration_admin;
ALTER TABLE public.contact_selection_snapshot OWNER TO sara_migration_admin;
ALTER TABLE public.contact_selection_target OWNER TO sara_migration_admin;
ALTER TABLE public.contact_bulk_job OWNER TO sara_migration_admin;
ALTER TABLE public.contact_bulk_outcome OWNER TO sara_migration_admin;

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'contact_label','contact_label_membership','contact_favourite','contact_view_preference',
    'contact_selection_snapshot','contact_selection_target','contact_bulk_job','contact_bulk_outcome'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', relation_name);
    IF relation_name IN ('contact_label','contact_label_membership') THEN
      EXECUTE format('CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))', relation_name);
    ELSIF relation_name IN ('contact_favourite','contact_view_preference','contact_selection_snapshot','contact_bulk_job') THEN
      EXECUTE format('CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id()) WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())', relation_name);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app, service_role', relation_name);
  END LOOP;
END $$;
CREATE POLICY sara_app_tenant_isolation ON public.contact_selection_target FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND EXISTS (
    SELECT 1 FROM public.contact_selection_snapshot s
    WHERE s.tenant_id = contact_selection_target.tenant_id AND s.id = snapshot_id
      AND s.user_id = public.app_current_user_id()))
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND EXISTS (
    SELECT 1 FROM public.contact_selection_snapshot s
    WHERE s.tenant_id = contact_selection_target.tenant_id AND s.id = snapshot_id
      AND s.user_id = public.app_current_user_id()));
CREATE POLICY sara_app_tenant_isolation ON public.contact_bulk_outcome FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND EXISTS (
    SELECT 1 FROM public.contact_bulk_job j
    WHERE j.tenant_id = contact_bulk_outcome.tenant_id AND j.id = job_id
      AND j.user_id = public.app_current_user_id()))
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND EXISTS (
    SELECT 1 FROM public.contact_bulk_job j
    WHERE j.tenant_id = contact_bulk_outcome.tenant_id AND j.id = job_id
      AND j.user_id = public.app_current_user_id()));
