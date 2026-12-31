SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.task_board ADD COLUMN type_rule text NOT NULL DEFAULT 'auto'
  CONSTRAINT task_board_type_rule_check CHECK (type_rule IN ('auto', 'on', 'off'));
ALTER TABLE public.board_scope ADD COLUMN filter_json jsonb;

ALTER TABLE public.board_scope DROP CONSTRAINT board_scope_type_check;
ALTER TABLE public.board_scope ADD CONSTRAINT board_scope_type_check CHECK (
  (scope_type IN ('initiative', 'goal') AND scope_object_ref_id IS NOT NULL AND entity_type_id IS NULL
    AND filter_json IS NULL)
  OR (scope_type = 'entity_type' AND scope_object_ref_id IS NULL AND entity_type_id IS NOT NULL
    AND mode = 'include' AND NOT include_descendants AND NOT is_default_creation_context
    AND filter_json IS NULL)
  OR (scope_type = 'filter' AND scope_object_ref_id IS NULL AND entity_type_id IS NULL
    AND filter_json IS NOT NULL AND jsonb_typeof(filter_json) = 'object'
    AND NOT include_descendants AND NOT is_default_creation_context)
);

CREATE OR REPLACE FUNCTION public.board_scope_validate_object_type_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  referenced_object_type TEXT;
  expected_object_type TEXT;
BEGIN
  IF NEW.scope_type = 'filter' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.task_board b
      WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.board_id AND b.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Filter scope requires a live Board' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.scope_type = 'entity_type' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.task_board b
      JOIN public.entity_type_definition t
        ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
      WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.board_id
        AND b.archived_at IS NULL AND t.id = NEW.entity_type_id
        AND (
          (t.entity_kind = 'custom' AND t.backing_type = 'generic_record')
          OR (t.backing_type = 'native_table' AND t.backing_object_type = 'task')
        )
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
      AND s.scope_type = 'filter'
  ) THEN
    IF NEW.created_by IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.board_membership m
      JOIN public.board_scope s ON s.tenant_id = m.tenant_id AND s.board_id = m.board_id
      JOIN public.task_board b ON b.tenant_id = m.tenant_id AND b.id = m.board_id
      JOIN public.object_ref ref ON ref.tenant_id = m.tenant_id AND ref.id = m.object_ref_id
      JOIN public.entity_type_definition t ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
      WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id AND m.board_id = NEW.board_id
        AND s.id = NEW.board_scope_id AND s.mode = NEW.effect
        AND b.archived_at IS NULL AND ref.deleted_at IS NULL
        AND (
          (ref.object_type = 'custom_entity_record' AND EXISTS (
            SELECT 1 FROM public.custom_entity_record r
            WHERE r.tenant_id = ref.tenant_id AND r.id = ref.object_id
              AND r.archived_at IS NULL AND r.entity_type_id = b.primary_entity_type_id
          ))
          OR (ref.object_type = 'task' AND t.backing_object_type = 'task' AND EXISTS (
            SELECT 1 FROM public.task task_record
            WHERE task_record.tenant_id = ref.tenant_id AND task_record.id = ref.object_id
              AND task_record.deleted_at IS NULL
          ))
        )
    ) THEN
      RAISE EXCEPTION 'Filter scope origin requires a live entry of the Board type'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.origin_kind = 'scope' AND EXISTS (
    SELECT 1 FROM public.board_scope s
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.board_scope_id
      AND s.scope_type = 'entity_type'
  ) THEN
    IF NEW.created_by IS NOT NULL OR (NOT EXISTS (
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
    ) AND NOT EXISTS (
      SELECT 1 FROM public.board_membership m
      JOIN public.object_ref ref ON ref.tenant_id = m.tenant_id AND ref.id = m.object_ref_id
      JOIN public.task task_record ON task_record.tenant_id = ref.tenant_id AND task_record.id = ref.object_id
      JOIN public.board_scope s ON s.tenant_id = m.tenant_id AND s.board_id = m.board_id
      JOIN public.task_board b ON b.tenant_id = m.tenant_id AND b.id = m.board_id
      JOIN public.entity_type_definition t ON t.tenant_id = s.tenant_id AND t.id = s.entity_type_id
      WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id AND m.board_id = NEW.board_id
        AND ref.object_type = 'task' AND ref.deleted_at IS NULL AND task_record.deleted_at IS NULL
        AND s.id = NEW.board_scope_id AND s.scope_type = 'entity_type' AND s.mode = NEW.effect
        AND b.archived_at IS NULL AND b.primary_entity_type_id = s.entity_type_id
        AND t.backing_type = 'native_table' AND t.backing_object_type = 'task'
        AND t.status = 'active' AND t.archived_at IS NULL
    )) THEN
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

CREATE OR REPLACE FUNCTION public.board_entity_scope_maintain_v1(p_tenant uuid, p_board uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  type_id uuid;
  lock_type uuid;
  type_kind text;
BEGIN
  SELECT b.primary_entity_type_id, t.entity_kind INTO type_id, type_kind FROM public.task_board b
  JOIN public.entity_type_definition t ON t.tenant_id = b.tenant_id AND t.id = b.primary_entity_type_id
  WHERE b.tenant_id = p_tenant AND b.id = p_board AND b.archived_at IS NULL
    AND (
      (t.entity_kind = 'custom' AND t.backing_type = 'generic_record' AND b.type_rule IN ('auto', 'on'))
      OR (t.backing_type = 'native_table' AND t.backing_object_type = 'task' AND b.type_rule = 'on')
    )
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
    IF type_kind = 'custom' THEN
      PERFORM public.board_entity_scope_reconcile_v1(p_tenant, p_board);
    END IF;
  END IF;
END;
$$;

DROP TRIGGER board_entity_scope_maintain ON public.task_board;
CREATE TRIGGER board_entity_scope_maintain
AFTER INSERT OR UPDATE OF primary_entity_type_id, archived_at, type_rule ON public.task_board
FOR EACH ROW EXECUTE FUNCTION public.board_entity_scope_board_trigger_v1();
