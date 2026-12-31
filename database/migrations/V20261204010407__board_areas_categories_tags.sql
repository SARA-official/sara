-- Board taxonomy and tenant-wide tag assignments on Tasks.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.task_board_phase (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  board_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  sort_order integer NOT NULL,
  UNIQUE (tenant_id, board_id, id),
  FOREIGN KEY (board_id, tenant_id) REFERENCES public.task_board (id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE public.task_board_area (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  board_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  sort_order integer NOT NULL,
  phase_id uuid,
  UNIQUE (tenant_id, board_id, id),
  FOREIGN KEY (board_id, tenant_id) REFERENCES public.task_board (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, board_id, phase_id)
    REFERENCES public.task_board_phase (tenant_id, board_id, id) ON DELETE SET NULL (phase_id)
);

CREATE TABLE public.task_board_category (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  board_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  sort_order integer NOT NULL,
  color text,
  UNIQUE (tenant_id, board_id, id),
  FOREIGN KEY (board_id, tenant_id) REFERENCES public.task_board (id, tenant_id) ON DELETE CASCADE
);

ALTER TABLE public.task
  ADD COLUMN area_id uuid,
  ADD COLUMN category_id uuid,
  ADD CONSTRAINT task_taxonomy_board_required
    CHECK (board_id IS NOT NULL OR (area_id IS NULL AND category_id IS NULL)),
  ADD CONSTRAINT task_board_area_fk FOREIGN KEY (tenant_id, board_id, area_id)
    REFERENCES public.task_board_area (tenant_id, board_id, id) ON DELETE SET NULL (area_id),
  ADD CONSTRAINT task_board_category_fk FOREIGN KEY (tenant_id, board_id, category_id)
    REFERENCES public.task_board_category (tenant_id, board_id, id) ON DELETE SET NULL (category_id);

ALTER TABLE public.tag ADD CONSTRAINT tag_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE public.task_tag (
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, task_id, tag_id),
  FOREIGN KEY (task_id, tenant_id) REFERENCES public.task (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, tag_id) REFERENCES public.tag (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX task_tag_tenant_tag_idx ON public.task_tag (tenant_id, tag_id);

DO $$
DECLARE
  relation regclass;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'public.task_board_phase'::regclass, 'public.task_board_area'::regclass,
    'public.task_board_category'::regclass, 'public.task_tag'::regclass
  ] LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO sara_migration_admin', relation);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, anon, authenticated, service_role, sara_app', relation);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO sara_app, service_role', relation);
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON %s TO sara_app
        USING (public.app_can_access_tenant(tenant_id))
        WITH CHECK (public.app_can_access_tenant(tenant_id))', relation
    );
  END LOOP;
END;
$$;
