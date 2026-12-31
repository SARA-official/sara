-- Board-local labels with the existing task.status as the workflow projection.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.task_board_status (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  board_id uuid NOT NULL,
  status_group text NOT NULL,
  label text NOT NULL CHECK (btrim(label) <> ''),
  color text,
  sort_order integer NOT NULL,
  parked boolean NOT NULL DEFAULT false,
  legacy_status text NOT NULL,
  CONSTRAINT task_board_status_board_fk
    FOREIGN KEY (board_id, tenant_id) REFERENCES public.task_board (id, tenant_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT task_board_status_board_id_key UNIQUE (tenant_id, board_id, id),
  CONSTRAINT task_board_status_projection_key UNIQUE (tenant_id, board_id, id, legacy_status),
  CONSTRAINT task_board_status_projection_check CHECK (
    (status_group = 'inbox' AND legacy_status = 'backlog')
    OR (status_group = 'todo' AND legacy_status IN ('backlog', 'todo'))
    OR (status_group IN ('in_progress', 'waiting') AND legacy_status = 'in_progress')
    OR (status_group = 'review' AND legacy_status = 'review')
    OR (status_group = 'complete' AND legacy_status = 'done')
    OR (status_group = 'closed_not_done' AND legacy_status = 'cancelled')
  )
);

ALTER TABLE public.task_board_status OWNER TO sara_migration_admin;
ALTER TABLE public.task_board_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_board_status FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.task_board_status TO sara_app, service_role;
CREATE POLICY sara_app_tenant_isolation ON public.task_board_status TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.task_board ADD COLUMN default_status_id uuid;
ALTER TABLE public.task
  ADD COLUMN status_id uuid,
  ADD COLUMN waiting_reason text,
  ADD COLUMN closed_reason text;
ALTER TABLE public.task_board
  ADD CONSTRAINT task_board_default_status_fk
  FOREIGN KEY (tenant_id, id, default_status_id)
  REFERENCES public.task_board_status (tenant_id, board_id, id);
ALTER TABLE public.task
  ADD CONSTRAINT task_status_board_required CHECK (status_id IS NULL OR board_id IS NOT NULL),
  ADD CONSTRAINT task_board_status_fk
    FOREIGN KEY (tenant_id, board_id, status_id, status)
    REFERENCES public.task_board_status (tenant_id, board_id, id, legacy_status)
    DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION public.seed_task_board_statuses_v1(p_tenant uuid, p_board uuid)
RETURNS uuid
LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  WITH seeded AS (
    INSERT INTO public.task_board_status
      (tenant_id, board_id, status_group, label, sort_order, legacy_status)
    VALUES
      (p_tenant, p_board, 'todo', 'Backlog', 0, 'backlog'),
      (p_tenant, p_board, 'todo', 'To do', 1, 'todo'),
      (p_tenant, p_board, 'in_progress', 'In progress', 0, 'in_progress'),
      (p_tenant, p_board, 'waiting', 'Waiting', 0, 'in_progress'),
      (p_tenant, p_board, 'review', 'Review', 0, 'review'),
      (p_tenant, p_board, 'complete', 'Done', 0, 'done'),
      (p_tenant, p_board, 'closed_not_done', 'Cancelled', 0, 'cancelled'),
      (p_tenant, p_board, 'closed_not_done', 'Duplicate', 1, 'cancelled'),
      (p_tenant, p_board, 'closed_not_done', 'Won’t do', 2, 'cancelled')
    RETURNING id, legacy_status
  )
  SELECT id FROM seeded WHERE legacy_status = 'todo'
$$;
ALTER FUNCTION public.seed_task_board_statuses_v1(uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.seed_task_board_statuses_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seed_task_board_statuses_v1(uuid, uuid) TO sara_app, service_role;

-- Hold the two existing relations locked through the backfill. FORCE RLS is restored before commit.
ALTER TABLE public.task_board NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task NO FORCE ROW LEVEL SECURITY;
-- Adding a projection is neither a Board edit nor recipient work on a handed-over Task.
ALTER TABLE public.task_board DISABLE TRIGGER task_board_version_stamp;
ALTER TABLE public.task_board DISABLE TRIGGER trg_task_board_updated_at;
ALTER TABLE public.task DISABLE TRIGGER mark_work_capture_handover_task_touch_v1;
UPDATE public.task_board
SET default_status_id = public.seed_task_board_statuses_v1(tenant_id, id);
UPDATE public.task AS task
SET status_id = board_status.id
FROM public.task_board_status AS board_status
WHERE task.tenant_id = board_status.tenant_id
  AND task.board_id = board_status.board_id
  AND task.status = board_status.legacy_status
  AND board_status.status_group <> 'waiting'
  AND (board_status.legacy_status <> 'cancelled' OR board_status.sort_order = 0);
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE public.task ENABLE TRIGGER mark_work_capture_handover_task_touch_v1;
ALTER TABLE public.task_board ENABLE TRIGGER trg_task_board_updated_at;
ALTER TABLE public.task_board ENABLE TRIGGER task_board_version_stamp;
ALTER TABLE public.task FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_board FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_board_status FORCE ROW LEVEL SECURITY;

CREATE FUNCTION public.seed_new_task_board_statuses_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.default_status_id := public.seed_task_board_statuses_v1(NEW.tenant_id, NEW.id);
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.seed_new_task_board_statuses_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.seed_new_task_board_statuses_v1() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER task_board_seed_statuses
  BEFORE INSERT ON public.task_board
  FOR EACH ROW EXECUTE FUNCTION public.seed_new_task_board_statuses_v1();

-- A stored status remains writable by an older Core or worker during the schema/runtime swap.
CREATE FUNCTION public.sync_legacy_task_status_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.board_id IS NOT DISTINCT FROM OLD.board_id THEN
      RETURN NEW;
    END IF;
    IF NEW.status_id IS DISTINCT FROM OLD.status_id THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.status_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.status_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.task_board_status AS board_status
    WHERE board_status.tenant_id = NEW.tenant_id
      AND board_status.board_id = NEW.board_id
      AND board_status.id = NEW.status_id
      AND board_status.legacy_status = NEW.status
  ) THEN
    RETURN NEW;
  END IF;

  SELECT board_status.id INTO NEW.status_id
  FROM public.task_board_status AS board_status
  WHERE board_status.tenant_id = NEW.tenant_id
    AND board_status.board_id = NEW.board_id
    AND board_status.legacy_status = NEW.status
    AND board_status.status_group <> 'waiting'
  ORDER BY board_status.parked, board_status.sort_order, board_status.id
  LIMIT 1;
  NEW.waiting_reason := NULL;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.sync_legacy_task_status_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.sync_legacy_task_status_v1() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER task_sync_legacy_status
  BEFORE INSERT OR UPDATE OF board_id, status ON public.task
  FOR EACH ROW EXECUTE FUNCTION public.sync_legacy_task_status_v1();
