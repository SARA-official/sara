-- 10.79 option A: primary custom-type Boards include every record through the existing
-- membership/origin projection. No UI/SARA/import-specific writer and no synthetic object_ref.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.board_scope ADD COLUMN entity_type_id uuid;
ALTER TABLE public.board_scope ALTER COLUMN scope_object_ref_id DROP NOT NULL;
ALTER TABLE public.board_scope DROP CONSTRAINT board_scope_type_check;
ALTER TABLE public.board_scope ADD CONSTRAINT board_scope_type_check CHECK (
  (scope_type IN ('initiative', 'goal') AND scope_object_ref_id IS NOT NULL AND entity_type_id IS NULL)
  OR (scope_type = 'entity_type' AND scope_object_ref_id IS NULL AND entity_type_id IS NOT NULL
    AND mode = 'include' AND NOT include_descendants AND NOT is_default_creation_context)
);
ALTER TABLE public.board_scope ADD CONSTRAINT board_scope_entity_type_fkey
  FOREIGN KEY (tenant_id, entity_type_id) REFERENCES public.entity_type_definition(tenant_id, id);
CREATE UNIQUE INDEX board_scope_one_entity_type ON public.board_scope (tenant_id, board_id)
  WHERE scope_type = 'entity_type';

CREATE OR REPLACE FUNCTION public.board_scope_validate_object_type_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  referenced_object_type TEXT;
  expected_object_type TEXT;
BEGIN
  IF NEW.scope_type = 'entity_type' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.task_board b
      JOIN public.entity_type_definition t
        ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
      WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.board_id
        AND b.archived_at IS NULL AND t.id = NEW.entity_type_id
        AND t.entity_kind = 'custom' AND t.backing_type = 'generic_record'
        AND t.status = 'active' AND t.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Entity type scope must match the live Board primary custom type'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT ref.object_type
  INTO referenced_object_type
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.scope_object_ref_id
    AND ref.deleted_at IS NULL;

  IF referenced_object_type IS NULL THEN
    RAISE EXCEPTION 'Board scope requires an active tenant-qualified object_ref'
      USING ERRCODE = '23514';
  END IF;

  expected_object_type := CASE NEW.scope_type
    WHEN 'initiative' THEN 'initiative'
    WHEN 'goal' THEN 'initiative_goal'
    ELSE NULL
  END;

  IF expected_object_type IS NULL OR referenced_object_type <> expected_object_type THEN
    RAISE EXCEPTION
      'Board scope type % does not match object_ref type %',
      NEW.scope_type,
      referenced_object_type
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.board_membership_origin_validate_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.origin_kind = 'scope' AND EXISTS (
    SELECT 1 FROM public.board_scope s
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.board_scope_id
      AND s.scope_type = 'entity_type'
  ) THEN
    IF NEW.created_by IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.board_membership m
      JOIN public.object_ref ref ON ref.tenant_id = m.tenant_id AND ref.id = m.object_ref_id
      JOIN public.custom_entity_record r ON r.tenant_id = ref.tenant_id AND r.id = ref.object_id
      JOIN public.board_scope s ON s.tenant_id = m.tenant_id AND s.board_id = m.board_id
      JOIN public.task_board b ON b.tenant_id = s.tenant_id AND b.id = s.board_id
      JOIN public.entity_type_definition t ON t.tenant_id = s.tenant_id AND t.id = s.entity_type_id
      WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id AND m.board_id = NEW.board_id
        AND s.id = NEW.board_scope_id AND s.mode = NEW.effect AND s.scope_type = 'entity_type'
        AND ref.object_type = 'custom_entity_record' AND ref.deleted_at IS NULL
        AND r.archived_at IS NULL AND r.entity_type_id = s.entity_type_id
        AND ref.entity_type_definition_id = s.entity_type_id
        AND b.archived_at IS NULL AND b.primary_entity_type_id = s.entity_type_id
        AND t.status = 'active' AND t.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Entity type scope origin requires a live tenant-qualified matching record'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.board_membership AS membership
    WHERE membership.tenant_id = NEW.tenant_id
      AND membership.board_id = NEW.board_id
      AND membership.id = NEW.membership_id
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership origin must reference a tenant-qualified membership on the same Board'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.origin_kind = 'legacy_primary' THEN
    IF NEW.created_by IS NOT NULL OR NOT EXISTS (
      SELECT 1
      FROM public.board_membership AS membership
      INNER JOIN public.object_ref AS task_ref
        ON task_ref.tenant_id = membership.tenant_id
       AND task_ref.id = membership.object_ref_id
       AND task_ref.object_type = 'task'
       AND task_ref.deleted_at IS NULL
      INNER JOIN public.task AS task_record
        ON task_record.tenant_id = task_ref.tenant_id
       AND task_record.id = task_ref.object_id
       AND task_record.deleted_at IS NULL
      WHERE membership.tenant_id = NEW.tenant_id
        AND membership.board_id = NEW.board_id
        AND membership.id = NEW.membership_id
        AND task_record.board_id = NEW.board_id
    ) THEN
      RAISE EXCEPTION
        'BRD2 legacy_primary origin must match the live Task primary Board and have no creator'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.origin_kind = 'scope' THEN
    IF NEW.created_by IS NOT NULL OR NOT EXISTS (
      SELECT 1
      FROM public.board_membership AS membership
      INNER JOIN public.object_ref AS task_ref
        ON task_ref.tenant_id = membership.tenant_id
       AND task_ref.id = membership.object_ref_id
       AND task_ref.object_type = 'task'
       AND task_ref.deleted_at IS NULL
      INNER JOIN public.task AS task_record
        ON task_record.tenant_id = task_ref.tenant_id
       AND task_record.id = task_ref.object_id
       AND task_record.deleted_at IS NULL
      INNER JOIN public.board_scope AS scope
        ON scope.tenant_id = membership.tenant_id
       AND scope.board_id = membership.board_id
       AND scope.id = NEW.board_scope_id
       AND scope.mode = NEW.effect
      INNER JOIN public.object_ref AS scope_ref
        ON scope_ref.tenant_id = scope.tenant_id
       AND scope_ref.id = scope.scope_object_ref_id
       AND scope_ref.deleted_at IS NULL
       AND (
         (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
         OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
       )
      WHERE membership.tenant_id = NEW.tenant_id
        AND membership.board_id = NEW.board_id
        AND membership.id = NEW.membership_id
        AND (
          (
            scope.scope_type = 'initiative'
            AND task_record.initiative_id = scope_ref.object_id
            AND (scope.include_descendants OR task_record.goal_id IS NULL)
          )
          OR (
            scope.scope_type = 'goal'
            AND task_record.goal_id = scope_ref.object_id
          )
        )
    ) THEN
      RAISE EXCEPTION
        'BRD2 scope origin must match its Board scope, effect, and exact live Task predicate and have no creator'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
DROP TRIGGER board_scope_validate_object_type ON public.board_scope;
CREATE TRIGGER board_scope_validate_object_type BEFORE INSERT OR UPDATE OF tenant_id, board_id, scope_type, scope_object_ref_id, entity_type_id
ON public.board_scope FOR EACH ROW EXECUTE FUNCTION public.board_scope_validate_object_type_v1();


-- The same tenant/type mutex in both creation directions prevents a lost enrollment when
-- a Board is created concurrently with its first records. Invoker rights preserve forced RLS.
CREATE FUNCTION public.board_entity_scope_lock_v1(p_tenant uuid, p_type uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('board-entity-scope:' || p_tenant::text || ':' || p_type::text, 0));
$$;

CREATE FUNCTION public.board_entity_scope_reconcile_v1(p_tenant uuid, p_board uuid, p_ref uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
  SELECT s.tenant_id, s.board_id, ref.id
  FROM public.board_scope s
  JOIN public.task_board b ON b.tenant_id = s.tenant_id AND b.id = s.board_id AND b.archived_at IS NULL
  JOIN public.entity_type_definition t ON t.tenant_id = s.tenant_id AND t.id = s.entity_type_id
    AND t.status = 'active' AND t.archived_at IS NULL
  JOIN public.custom_entity_record r ON r.tenant_id = s.tenant_id AND r.entity_type_id = s.entity_type_id
    AND r.archived_at IS NULL
  JOIN public.object_ref ref ON ref.tenant_id = r.tenant_id AND ref.object_id = r.id
    AND ref.object_type = 'custom_entity_record' AND ref.entity_type_definition_id = s.entity_type_id
    AND ref.deleted_at IS NULL
  WHERE s.tenant_id = p_tenant AND s.board_id = p_board AND s.scope_type = 'entity_type'
    AND b.primary_entity_type_id = s.entity_type_id AND (p_ref IS NULL OR ref.id = p_ref)
  ON CONFLICT (tenant_id, board_id, object_ref_id) DO NOTHING;

  INSERT INTO public.board_membership_origin
    (tenant_id, board_id, membership_id, origin_kind, effect, origin_key, board_scope_id)
  SELECT s.tenant_id, s.board_id, m.id, 'scope', s.mode, 'scope:' || s.id::text, s.id
  FROM public.board_scope s
  JOIN public.task_board b ON b.tenant_id = s.tenant_id AND b.id = s.board_id AND b.archived_at IS NULL
  JOIN public.entity_type_definition t ON t.tenant_id = s.tenant_id AND t.id = s.entity_type_id
    AND t.status = 'active' AND t.archived_at IS NULL
  JOIN public.board_membership m ON m.tenant_id = s.tenant_id AND m.board_id = s.board_id
  JOIN public.object_ref ref ON ref.tenant_id = m.tenant_id AND ref.id = m.object_ref_id
    AND ref.object_type = 'custom_entity_record' AND ref.entity_type_definition_id = s.entity_type_id
    AND ref.deleted_at IS NULL
  JOIN public.custom_entity_record r ON r.tenant_id = ref.tenant_id AND r.id = ref.object_id
    AND r.entity_type_id = s.entity_type_id AND r.archived_at IS NULL
  WHERE s.tenant_id = p_tenant AND s.board_id = p_board AND s.scope_type = 'entity_type'
    AND b.primary_entity_type_id = s.entity_type_id AND (p_ref IS NULL OR ref.id = p_ref)
  ON CONFLICT (tenant_id, membership_id, origin_key) DO NOTHING;

  -- Remove only our obsolete scope reason, never an explicit include/exclude or its membership.
  DELETE FROM public.board_membership_origin o USING public.board_scope s, public.board_membership m
  WHERE s.tenant_id = p_tenant AND s.board_id = p_board AND s.scope_type = 'entity_type'
    AND o.tenant_id = s.tenant_id AND o.board_scope_id = s.id AND o.origin_kind = 'scope'
    AND m.tenant_id = o.tenant_id AND m.id = o.membership_id
    AND (p_ref IS NULL OR m.object_ref_id = p_ref)
    AND NOT EXISTS (
      SELECT 1 FROM public.object_ref ref
      JOIN public.custom_entity_record r ON r.tenant_id = ref.tenant_id AND r.id = ref.object_id
      WHERE ref.tenant_id = m.tenant_id AND ref.id = m.object_ref_id
        AND ref.object_type = 'custom_entity_record' AND ref.deleted_at IS NULL
        AND ref.entity_type_definition_id = s.entity_type_id
        AND r.entity_type_id = s.entity_type_id AND r.archived_at IS NULL
    );
END;
$$;

CREATE FUNCTION public.board_entity_scope_maintain_v1(p_tenant uuid, p_board uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE type_id uuid; lock_type uuid;
BEGIN
  SELECT b.primary_entity_type_id INTO type_id FROM public.task_board b
  JOIN public.entity_type_definition t ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
  WHERE b.tenant_id = p_tenant AND b.id = p_board AND b.archived_at IS NULL
    AND t.entity_kind = 'custom' AND t.backing_type = 'generic_record'
    AND t.status = 'active' AND t.archived_at IS NULL;
  FOR lock_type IN
    SELECT id FROM (
      SELECT type_id AS id UNION SELECT entity_type_id FROM public.board_scope
      WHERE tenant_id = p_tenant AND board_id = p_board AND scope_type = 'entity_type'
    ) targets WHERE id IS NOT NULL ORDER BY id
  LOOP
    PERFORM public.board_entity_scope_lock_v1(p_tenant, lock_type);
  END LOOP;
  DELETE FROM public.board_scope WHERE tenant_id = p_tenant AND board_id = p_board
    AND scope_type = 'entity_type' AND entity_type_id IS DISTINCT FROM type_id;
  IF type_id IS NOT NULL THEN
    INSERT INTO public.board_scope (tenant_id, board_id, scope_type, entity_type_id)
    VALUES (p_tenant, p_board, 'entity_type', type_id)
    ON CONFLICT (tenant_id, board_id) WHERE scope_type = 'entity_type' DO NOTHING;
    PERFORM public.board_entity_scope_reconcile_v1(p_tenant, p_board);
  END IF;
END;
$$;

CREATE FUNCTION public.board_entity_scope_board_trigger_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM public.board_entity_scope_maintain_v1(NEW.tenant_id, NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER board_entity_scope_maintain AFTER INSERT OR UPDATE OF primary_entity_type_id, archived_at
ON public.task_board FOR EACH ROW EXECUTE FUNCTION public.board_entity_scope_board_trigger_v1();

CREATE FUNCTION public.board_entity_scope_ref_trigger_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE target_board uuid;
BEGIN
  IF NEW.object_type <> 'custom_entity_record' OR NEW.entity_type_definition_id IS NULL THEN RETURN NULL; END IF;
  PERFORM public.board_entity_scope_lock_v1(NEW.tenant_id, NEW.entity_type_definition_id);
  FOR target_board IN
    SELECT s.board_id FROM public.board_scope s
    WHERE s.tenant_id = NEW.tenant_id AND s.scope_type = 'entity_type'
      AND s.entity_type_id = NEW.entity_type_definition_id ORDER BY s.board_id
  LOOP
    PERFORM public.board_entity_scope_reconcile_v1(NEW.tenant_id, target_board, NEW.id);
  END LOOP;
  RETURN NULL;
END;
$$;
-- object_ref is already maintained by the ONE custom-record identity trigger on every path.
CREATE TRIGGER board_entity_scope_record_reconcile
AFTER INSERT OR UPDATE OF deleted_at, entity_type_definition_id ON public.object_ref
FOR EACH ROW EXECUTE FUNCTION public.board_entity_scope_ref_trigger_v1();

CREATE FUNCTION public.board_entity_scope_type_trigger_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE target_board uuid;
BEGIN
  FOR target_board IN SELECT id FROM public.task_board WHERE tenant_id = NEW.tenant_id
    AND primary_entity_type_id = NEW.id ORDER BY id
  LOOP
    PERFORM public.board_entity_scope_maintain_v1(NEW.tenant_id, target_board);
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER board_entity_scope_type_lifecycle AFTER UPDATE OF status, archived_at
ON public.entity_type_definition FOR EACH ROW EXECUTE FUNCTION public.board_entity_scope_type_trigger_v1();


ALTER FUNCTION public.board_entity_scope_lock_v1(uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_lock_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_lock_v1(uuid, uuid) TO sara_app;
ALTER FUNCTION public.board_entity_scope_reconcile_v1(uuid, uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_reconcile_v1(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_reconcile_v1(uuid, uuid, uuid) TO sara_app;
ALTER FUNCTION public.board_entity_scope_maintain_v1(uuid, uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_maintain_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_maintain_v1(uuid, uuid) TO sara_app;
ALTER FUNCTION public.board_entity_scope_board_trigger_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_board_trigger_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_board_trigger_v1() TO sara_app;
ALTER FUNCTION public.board_entity_scope_ref_trigger_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_ref_trigger_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_ref_trigger_v1() TO sara_app;
ALTER FUNCTION public.board_entity_scope_type_trigger_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_entity_scope_type_trigger_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_entity_scope_type_trigger_v1() TO sara_app;

-- Existing Boards/records use exactly the same reconciler as future writes, not an ad-hoc origin seed.
DO $backfill$
DECLARE target_rec record;
BEGIN
  FOR target_rec IN SELECT tb.tenant_id AS tenant_id, tb.id AS board_id FROM public.task_board tb
    JOIN public.entity_type_definition t ON t.tenant_id = tb.tenant_id AND t.id = tb.primary_entity_type_id
    WHERE t.entity_kind = 'custom' AND t.backing_type = 'generic_record'
      AND t.status = 'active' AND t.archived_at IS NULL AND tb.archived_at IS NULL
    ORDER BY tb.tenant_id, tb.primary_entity_type_id, tb.id
  LOOP
    PERFORM public.board_entity_scope_maintain_v1(target_rec.tenant_id, target_rec.board_id);
  END LOOP;
END;
$backfill$;
