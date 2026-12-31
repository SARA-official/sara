/**
 * Migration: BRD2 Board membership v1.
 *
 * Adds durable Task membership, simultaneous membership origins, a minimal
 * system Kanban view identity, and view-scoped position storage around the
 * existing `task_board` physical Board store. Legacy `task.board_id` remains the
 * rollback-authoritative primary projection.
 */

import { CompiledQuery, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL row_security = off;

DO $brd2_membership_required_tables$
BEGIN
  IF to_regclass('public.task') IS NULL
    OR to_regclass('public.task_board') IS NULL
    OR to_regclass('public.board_scope') IS NULL
    OR to_regclass('public.object_ref') IS NULL
  THEN
    RAISE EXCEPTION
      'BRD2 membership preflight failed: required BRD1/Task tables are missing'
      USING ERRCODE = '42P01';
  END IF;
END
$brd2_membership_required_tables$;

-- Freeze source inputs in a deterministic order through reconciliation and
-- postcheck. SHARE blocks concurrent Task/Board/scope/ref writes and the
-- bounded lock_timeout makes a contested deployment fail closed.
LOCK TABLE
  public.task_board,
  public.task,
  public.board_scope,
  public.object_ref
IN SHARE MODE;

-- BRD1 forces RLS on board_scope. The table-owner migration role needs an
-- all-tenant scope snapshot, so disable it transactionally under the retained
-- write-blocking lock and restore ENABLE+FORCE before commit.
ALTER TABLE public.board_scope NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_scope DISABLE ROW LEVEL SECURITY;

DO $brd2_membership_preflight$
DECLARE
  invalid_constraint_names TEXT[];
BEGIN
  IF to_regclass('public.task') IS NULL
    OR to_regclass('public.task_board') IS NULL
    OR to_regclass('public.board_scope') IS NULL
    OR to_regclass('public.object_ref') IS NULL
  THEN
    RAISE EXCEPTION
      'BRD2 membership preflight failed: required BRD1/Task tables are missing'
      USING ERRCODE = '42P01';
  END IF;

  SELECT array_agg(required.name ORDER BY required.name)
  INTO invalid_constraint_names
  FROM (
    VALUES
      ('public.task_board'::regclass, 'fk_task_board_goal_tenant'),
      ('public.task_board'::regclass, 'fk_task_board_initiative_tenant'),
      ('public.task'::regclass, 'fk_task_board_tenant'),
      ('public.task'::regclass, 'fk_task_goal_tenant')
  ) AS required(table_oid, name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = required.table_oid
      AND constraint_record.conname = required.name
      AND constraint_record.contype = 'f'
      AND constraint_record.convalidated
  );

  IF invalid_constraint_names IS NOT NULL THEN
    RAISE EXCEPTION
      'BRD2 membership preflight failed: required foreign keys are missing or not validated: %',
      array_to_string(invalid_constraint_names, ', ')
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.task AS task_record
    LEFT JOIN public.object_ref AS ref
      ON ref.tenant_id = task_record.tenant_id
     AND ref.object_type = 'task'
     AND ref.object_id = task_record.id
     AND ref.deleted_at IS NULL
    WHERE task_record.deleted_at IS NULL
      AND ref.id IS NULL
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership preflight failed: a live Task lacks an active canonical object_ref'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.object_ref AS ref
    WHERE ref.object_type = 'task'
      AND ref.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.task AS task_record
        WHERE task_record.tenant_id = ref.tenant_id
          AND task_record.id = ref.object_id
          AND task_record.deleted_at IS NULL
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership preflight failed: a stale Task object_ref remains active'
      USING ERRCODE = '23514';
  END IF;
END
$brd2_membership_preflight$;

-- BRD2 owns derived scope exclusions. Default creation scopes remain includes.
DO $brd2_board_scope_mode$
DECLARE
  current_definition TEXT;
BEGIN
  SELECT pg_get_constraintdef(constraint_record.oid)
  INTO current_definition
  FROM pg_constraint AS constraint_record
  WHERE constraint_record.conrelid = 'public.board_scope'::regclass
    AND constraint_record.conname = 'board_scope_mode_check'
    AND constraint_record.contype = 'c';

  IF current_definition IS NULL OR current_definition NOT ILIKE '%exclude%' THEN
    ALTER TABLE public.board_scope
      DROP CONSTRAINT IF EXISTS board_scope_mode_check;
    ALTER TABLE public.board_scope
      ADD CONSTRAINT board_scope_mode_check
      CHECK (mode IN ('include', 'exclude'));
  END IF;
END
$brd2_board_scope_mode$;

CREATE TABLE IF NOT EXISTS public.board_membership (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  board_id UUID NOT NULL,
  object_ref_id UUID NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_effect TEXT NOT NULL DEFAULT 'none',
  winning_origin_kind TEXT NULL,
  winning_origin_id UUID NULL,
  version BIGINT NOT NULL DEFAULT 1,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_membership_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_membership_tenant_board_id_unique UNIQUE (tenant_id, board_id, id),
  CONSTRAINT board_membership_identity_unique UNIQUE (tenant_id, board_id, object_ref_id),
  CONSTRAINT board_membership_board_tenant_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board(id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT board_membership_object_ref_tenant_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id),
  CONSTRAINT board_membership_resolved_effect_check
    CHECK (resolved_effect IN ('include', 'exclude', 'none')),
  CONSTRAINT board_membership_winning_origin_kind_check
    CHECK (
      winning_origin_kind IS NULL
      OR winning_origin_kind IN ('legacy_primary', 'explicit', 'scope', 'pinned')
    ),
  CONSTRAINT board_membership_resolution_shape_check
    CHECK (
      (
        resolved_effect = 'none'
        AND NOT is_active
        AND winning_origin_kind IS NULL
        AND winning_origin_id IS NULL
      )
      OR (
        resolved_effect = 'include'
        AND is_active
        AND winning_origin_kind IS NOT NULL
        AND winning_origin_id IS NOT NULL
      )
      OR (
        resolved_effect = 'exclude'
        AND NOT is_active
        AND winning_origin_kind IS NOT NULL
        AND winning_origin_id IS NOT NULL
      )
    ),
  CONSTRAINT board_membership_version_check CHECK (version > 0)
);

CREATE TABLE IF NOT EXISTS public.board_membership_origin (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  board_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  origin_kind TEXT NOT NULL,
  effect TEXT NOT NULL,
  origin_key TEXT NOT NULL,
  board_scope_id UUID NULL,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_membership_origin_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_membership_origin_winner_identity_unique
    UNIQUE (tenant_id, membership_id, id, origin_kind),
  CONSTRAINT board_membership_origin_identity_unique
    UNIQUE (tenant_id, membership_id, origin_key),
  CONSTRAINT board_membership_origin_membership_tenant_fkey
    FOREIGN KEY (tenant_id, board_id, membership_id)
    REFERENCES public.board_membership(tenant_id, board_id, id)
    ON DELETE CASCADE,
  CONSTRAINT board_membership_origin_scope_tenant_fkey
    FOREIGN KEY (tenant_id, board_scope_id)
    REFERENCES public.board_scope(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT board_membership_origin_kind_check
    CHECK (origin_kind IN ('legacy_primary', 'explicit', 'scope')),
  CONSTRAINT board_membership_origin_effect_check
    CHECK (effect IN ('include', 'exclude')),
  CONSTRAINT board_membership_origin_key_check
    CHECK (btrim(origin_key) <> ''),
  CONSTRAINT board_membership_origin_shape_check
    CHECK (
      (
        origin_kind = 'legacy_primary'
        AND effect = 'include'
        AND origin_key = 'legacy_primary'
        AND board_scope_id IS NULL
        AND created_by IS NULL
      )
      OR (
        origin_kind = 'explicit'
        AND origin_key = 'explicit'
        AND board_scope_id IS NULL
      )
      OR (
        origin_kind = 'scope'
        AND board_scope_id IS NOT NULL
        AND origin_key = 'scope:' || board_scope_id::text
        AND created_by IS NULL
      )
    )
);

DO $brd2_membership_winner_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.board_membership'::regclass
      AND constraint_record.conname = 'board_membership_winner_origin_fkey'
  ) THEN
    ALTER TABLE public.board_membership
      ADD CONSTRAINT board_membership_winner_origin_fkey
      FOREIGN KEY (tenant_id, id, winning_origin_id, winning_origin_kind)
      REFERENCES public.board_membership_origin(
        tenant_id,
        membership_id,
        id,
        origin_kind
      )
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$brd2_membership_winner_constraint$;

CREATE TABLE IF NOT EXISTS public.board_view (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  board_id UUID NOT NULL,
  key TEXT NOT NULL DEFAULT 'legacy-kanban',
  name TEXT NOT NULL DEFAULT 'Kanban',
  view_type TEXT NOT NULL DEFAULT 'kanban',
  is_system BOOLEAN NOT NULL DEFAULT TRUE,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_view_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_view_tenant_board_id_unique UNIQUE (tenant_id, board_id, id),
  CONSTRAINT board_view_identity_unique UNIQUE (tenant_id, board_id, key),
  CONSTRAINT board_view_board_tenant_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board(id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT board_view_key_check CHECK (key = 'legacy-kanban'),
  CONSTRAINT board_view_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT board_view_type_check CHECK (view_type = 'kanban'),
  CONSTRAINT board_view_system_check CHECK (is_system),
  CONSTRAINT board_view_version_check CHECK (version > 0)
);

CREATE TABLE IF NOT EXISTS public.board_view_item_position (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  view_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  group_key TEXT NOT NULL,
  position BIGINT NOT NULL,
  version BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_view_item_position_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_view_item_position_identity_unique
    UNIQUE (tenant_id, view_id, membership_id, group_key),
  CONSTRAINT board_view_item_position_view_tenant_fkey
    FOREIGN KEY (tenant_id, view_id)
    REFERENCES public.board_view(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT board_view_item_position_membership_tenant_fkey
    FOREIGN KEY (tenant_id, membership_id)
    REFERENCES public.board_membership(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT board_view_item_position_group_key_check
    CHECK (group_key = btrim(group_key) AND group_key <> ''),
  CONSTRAINT board_view_item_position_position_check CHECK (position >= 0),
  CONSTRAINT board_view_item_position_version_check CHECK (version > 0)
);

-- A replay reconciles these derived relations as one unit. Keep concurrent
-- runtime writes out until the final invariant checks have committed.
LOCK TABLE
  public.board_membership,
  public.board_membership_origin,
  public.board_view,
  public.board_view_item_position
IN SHARE MODE;

-- Replay may run as the non-BYPASSRLS table owner after a prior successful
-- FORCE RLS apply. DDL and source locks are held through commit, so temporarily
-- disabling owned-table RLS is transactional and has no externally visible
-- unprotected window; the policies are restored and forced below.
ALTER TABLE public.board_membership NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_origin NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_origin DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_view NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_item_position NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_item_position DISABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_board_membership_active_board
  ON public.board_membership (tenant_id, board_id, is_active, object_ref_id);

CREATE INDEX IF NOT EXISTS idx_board_membership_active_object
  ON public.board_membership (tenant_id, object_ref_id, is_active, board_id);

CREATE INDEX IF NOT EXISTS idx_board_membership_origin_membership_precedence
  ON public.board_membership_origin (
    tenant_id,
    membership_id,
    origin_kind,
    effect,
    origin_key
  );

CREATE INDEX IF NOT EXISTS idx_board_membership_origin_scope
  ON public.board_membership_origin (tenant_id, board_scope_id, membership_id)
  WHERE board_scope_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_board_view_board
  ON public.board_view (tenant_id, board_id, key);

CREATE INDEX IF NOT EXISTS idx_board_view_item_position_order
  ON public.board_view_item_position (tenant_id, view_id, group_key, position, membership_id);

CREATE OR REPLACE FUNCTION public.board_identity_keys_immutable_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_identity_keys_immutable$
DECLARE
  identity_column TEXT;
BEGIN
  FOREACH identity_column IN ARRAY TG_ARGV
  LOOP
    IF to_jsonb(OLD) -> identity_column IS DISTINCT FROM to_jsonb(NEW) -> identity_column THEN
      RAISE EXCEPTION
        'BRD2 %.% is an immutable identity key', TG_TABLE_NAME, identity_column
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$board_identity_keys_immutable$;

CREATE OR REPLACE FUNCTION public.board_membership_validate_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_membership_validate_object_ref$
DECLARE
  referenced_object_type TEXT;
BEGIN
  SELECT ref.object_type
  INTO referenced_object_type
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.object_ref_id
    AND ref.deleted_at IS NULL;

  IF referenced_object_type IS DISTINCT FROM 'task' THEN
    RAISE EXCEPTION
      'BRD2 Board membership requires an active tenant-qualified Task object_ref'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$board_membership_validate_object_ref$;

CREATE OR REPLACE FUNCTION public.board_membership_origin_validate_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_membership_origin_validate$
BEGIN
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
$board_membership_origin_validate$;

CREATE OR REPLACE FUNCTION public.board_view_item_position_validate_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_view_item_position_validate$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.board_view AS view_record
    INNER JOIN public.board_membership AS membership
      ON membership.tenant_id = view_record.tenant_id
     AND membership.board_id = view_record.board_id
    WHERE view_record.tenant_id = NEW.tenant_id
      AND view_record.id = NEW.view_id
      AND membership.id = NEW.membership_id
  ) THEN
    RAISE EXCEPTION
      'BRD2 Board position requires a view and membership on the same tenant-qualified Board'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$board_view_item_position_validate$;

CREATE OR REPLACE FUNCTION public.board_membership_touch_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $board_membership_touch_updated_at$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$board_membership_touch_updated_at$;

CREATE OR REPLACE FUNCTION public.board_view_ensure_legacy_kanban_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_view_ensure_legacy_kanban$
BEGIN
  INSERT INTO public.board_view (
    tenant_id,
    board_id,
    key,
    name,
    view_type,
    is_system
  )
  VALUES (NEW.tenant_id, NEW.id, 'legacy-kanban', 'Kanban', 'kanban', TRUE)
  ON CONFLICT (tenant_id, board_id, key) DO NOTHING;

  RETURN NEW;
END;
$board_view_ensure_legacy_kanban$;

CREATE OR REPLACE FUNCTION public.board_membership_resolve_v1(
  p_tenant_id UUID,
  p_membership_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_membership_resolve$
DECLARE
  winner_id UUID;
  winner_kind TEXT;
  winner_effect TEXT;
BEGIN
  PERFORM 1
  FROM public.board_membership AS membership
  WHERE membership.tenant_id = p_tenant_id
    AND membership.id = p_membership_id
  -- Compatible with the FK KEY SHARE lock acquired by child-origin INSERTs,
  -- while still serializing every resolver for this membership.
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT origin.id, origin.origin_kind, origin.effect
  INTO winner_id, winner_kind, winner_effect
  FROM public.board_membership_origin AS origin
  WHERE origin.tenant_id = p_tenant_id
    AND origin.membership_id = p_membership_id
  ORDER BY
    CASE
      -- Reserved for the future pinned-origin writer; BRD2 storage remains
      -- restricted to legacy_primary, explicit, and scope origins.
      WHEN origin.origin_kind = 'pinned' AND origin.effect = 'include' THEN 600
      WHEN origin.origin_kind = 'legacy_primary' AND origin.effect = 'include' THEN 500
      WHEN origin.origin_kind = 'explicit' AND origin.effect = 'exclude' THEN 400
      WHEN origin.origin_kind = 'explicit' AND origin.effect = 'include' THEN 300
      WHEN origin.origin_kind = 'scope' AND origin.effect = 'exclude' THEN 200
      WHEN origin.origin_kind = 'scope' AND origin.effect = 'include' THEN 100
      ELSE 0
    END DESC,
    origin.origin_key ASC,
    origin.id ASC
  LIMIT 1;

  IF NOT FOUND THEN
    winner_id := NULL;
    winner_kind := NULL;
    winner_effect := 'none';
  END IF;

  UPDATE public.board_membership AS membership
  SET
    is_active = winner_effect = 'include',
    resolved_effect = winner_effect,
    winning_origin_kind = winner_kind,
    winning_origin_id = winner_id,
    version = membership.version + 1,
    resolved_at = NOW(),
    updated_at = NOW()
  WHERE membership.tenant_id = p_tenant_id
    AND membership.id = p_membership_id
    AND (
      membership.is_active,
      membership.resolved_effect,
      membership.winning_origin_kind,
      membership.winning_origin_id
    ) IS DISTINCT FROM (
      winner_effect = 'include',
      winner_effect,
      winner_kind,
      winner_id
    );
END;
$board_membership_resolve$;

CREATE OR REPLACE FUNCTION public.board_membership_origin_resolve_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_membership_origin_resolve$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.board_membership_resolve_v1(OLD.tenant_id, OLD.membership_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE'
    AND (OLD.tenant_id, OLD.membership_id) IS DISTINCT FROM (NEW.tenant_id, NEW.membership_id)
  THEN
    PERFORM public.board_membership_resolve_v1(OLD.tenant_id, OLD.membership_id);
  END IF;

  PERFORM public.board_membership_resolve_v1(NEW.tenant_id, NEW.membership_id);
  RETURN NEW;
END;
$board_membership_origin_resolve$;

REVOKE ALL ON FUNCTION public.board_identity_keys_immutable_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_membership_validate_object_ref_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_membership_origin_validate_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_view_item_position_validate_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_membership_touch_updated_at_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_view_ensure_legacy_kanban_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_membership_resolve_v1(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_membership_origin_resolve_v1() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.board_identity_keys_immutable_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_membership_validate_object_ref_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_membership_origin_validate_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_view_item_position_validate_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_membership_touch_updated_at_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_view_ensure_legacy_kanban_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_membership_resolve_v1(UUID, UUID) TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_membership_origin_resolve_v1() TO sara_app;

DROP TRIGGER IF EXISTS board_membership_identity_immutable ON public.board_membership;
CREATE TRIGGER board_membership_identity_immutable
BEFORE UPDATE OF id, tenant_id, board_id, object_ref_id
ON public.board_membership
FOR EACH ROW
EXECUTE FUNCTION public.board_identity_keys_immutable_v1(
  'id', 'tenant_id', 'board_id', 'object_ref_id'
);

DROP TRIGGER IF EXISTS board_membership_validate_object_ref ON public.board_membership;
CREATE TRIGGER board_membership_validate_object_ref
BEFORE INSERT OR UPDATE OF tenant_id, object_ref_id
ON public.board_membership
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_validate_object_ref_v1();

DROP TRIGGER IF EXISTS board_membership_origin_validate ON public.board_membership_origin;
DROP TRIGGER IF EXISTS board_membership_origin_identity_immutable
ON public.board_membership_origin;
CREATE TRIGGER board_membership_origin_identity_immutable
BEFORE UPDATE OF id, tenant_id, board_id, membership_id, origin_kind, origin_key, board_scope_id
ON public.board_membership_origin
FOR EACH ROW
EXECUTE FUNCTION public.board_identity_keys_immutable_v1(
  'id', 'tenant_id', 'board_id', 'membership_id', 'origin_kind', 'origin_key', 'board_scope_id'
);

CREATE TRIGGER board_membership_origin_validate
BEFORE INSERT OR UPDATE OF tenant_id, board_id, membership_id, origin_kind, effect,
  origin_key, board_scope_id
ON public.board_membership_origin
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_origin_validate_v1();

DROP TRIGGER IF EXISTS board_membership_origin_set_updated_at
ON public.board_membership_origin;
CREATE TRIGGER board_membership_origin_set_updated_at
BEFORE UPDATE ON public.board_membership_origin
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_touch_updated_at_v1();

DROP TRIGGER IF EXISTS board_membership_origin_resolve
ON public.board_membership_origin;
CREATE TRIGGER board_membership_origin_resolve
AFTER INSERT OR UPDATE OR DELETE ON public.board_membership_origin
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_origin_resolve_v1();

DROP TRIGGER IF EXISTS board_view_identity_immutable ON public.board_view;
CREATE TRIGGER board_view_identity_immutable
BEFORE UPDATE OF id, tenant_id, board_id, key
ON public.board_view
FOR EACH ROW
EXECUTE FUNCTION public.board_identity_keys_immutable_v1(
  'id', 'tenant_id', 'board_id', 'key'
);

DROP TRIGGER IF EXISTS board_view_set_updated_at ON public.board_view;
CREATE TRIGGER board_view_set_updated_at
BEFORE UPDATE ON public.board_view
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_touch_updated_at_v1();

DROP TRIGGER IF EXISTS task_board_ensure_legacy_kanban_view ON public.task_board;
CREATE TRIGGER task_board_ensure_legacy_kanban_view
AFTER INSERT ON public.task_board
FOR EACH ROW
EXECUTE FUNCTION public.board_view_ensure_legacy_kanban_v1();

DROP TRIGGER IF EXISTS board_view_item_position_validate
ON public.board_view_item_position;
DROP TRIGGER IF EXISTS board_view_item_position_identity_immutable
ON public.board_view_item_position;
CREATE TRIGGER board_view_item_position_identity_immutable
BEFORE UPDATE OF id, tenant_id, view_id, membership_id, group_key
ON public.board_view_item_position
FOR EACH ROW
EXECUTE FUNCTION public.board_identity_keys_immutable_v1(
  'id', 'tenant_id', 'view_id', 'membership_id', 'group_key'
);

CREATE TRIGGER board_view_item_position_validate
BEFORE INSERT OR UPDATE OF tenant_id, view_id, membership_id
ON public.board_view_item_position
FOR EACH ROW
EXECUTE FUNCTION public.board_view_item_position_validate_v1();

DROP TRIGGER IF EXISTS board_view_item_position_set_updated_at
ON public.board_view_item_position;
CREATE TRIGGER board_view_item_position_set_updated_at
BEFORE UPDATE ON public.board_view_item_position
FOR EACH ROW
EXECUTE FUNCTION public.board_membership_touch_updated_at_v1();

-- Preserve stable membership identities while reconciling reproducible legacy
-- and scope origins. Explicit origins are never touched by migration replay.
INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
SELECT task_record.tenant_id, task_record.board_id, ref.id
FROM public.task AS task_record
INNER JOIN public.object_ref AS ref
  ON ref.tenant_id = task_record.tenant_id
 AND ref.object_type = 'task'
 AND ref.object_id = task_record.id
 AND ref.deleted_at IS NULL
WHERE task_record.deleted_at IS NULL
  AND task_record.board_id IS NOT NULL
ON CONFLICT (tenant_id, board_id, object_ref_id) DO NOTHING;

INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
SELECT DISTINCT scope.tenant_id, scope.board_id, task_ref.id
FROM public.board_scope AS scope
INNER JOIN public.object_ref AS scope_ref
  ON scope_ref.tenant_id = scope.tenant_id
 AND scope_ref.id = scope.scope_object_ref_id
 AND scope_ref.deleted_at IS NULL
 AND (
   (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
   OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
 )
INNER JOIN public.task AS task_record
  ON task_record.tenant_id = scope.tenant_id
 AND task_record.deleted_at IS NULL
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
INNER JOIN public.object_ref AS task_ref
  ON task_ref.tenant_id = task_record.tenant_id
 AND task_ref.object_type = 'task'
 AND task_ref.object_id = task_record.id
 AND task_ref.deleted_at IS NULL
ON CONFLICT (tenant_id, board_id, object_ref_id) DO NOTHING;

-- Remove only reproducible origins that no longer match their owning source.
DELETE FROM public.board_membership_origin AS origin
USING public.board_membership AS membership
WHERE origin.tenant_id = membership.tenant_id
  AND origin.membership_id = membership.id
  AND origin.origin_kind = 'legacy_primary'
  AND NOT EXISTS (
    SELECT 1
    FROM public.object_ref AS ref
    INNER JOIN public.task AS task_record
      ON task_record.tenant_id = ref.tenant_id
     AND task_record.id = ref.object_id
     AND task_record.deleted_at IS NULL
    WHERE ref.tenant_id = membership.tenant_id
      AND ref.id = membership.object_ref_id
      AND ref.object_type = 'task'
      AND ref.deleted_at IS NULL
      AND task_record.board_id = membership.board_id
  );

DELETE FROM public.board_membership_origin AS origin
USING public.board_membership AS membership
WHERE origin.tenant_id = membership.tenant_id
  AND origin.membership_id = membership.id
  AND origin.origin_kind = 'scope'
  AND NOT EXISTS (
    SELECT 1
    FROM public.board_scope AS scope
    INNER JOIN public.object_ref AS scope_ref
      ON scope_ref.tenant_id = scope.tenant_id
     AND scope_ref.id = scope.scope_object_ref_id
     AND scope_ref.deleted_at IS NULL
     AND (
       (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
       OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
     )
    INNER JOIN public.object_ref AS task_ref
      ON task_ref.tenant_id = membership.tenant_id
     AND task_ref.id = membership.object_ref_id
     AND task_ref.object_type = 'task'
     AND task_ref.deleted_at IS NULL
    INNER JOIN public.task AS task_record
      ON task_record.tenant_id = task_ref.tenant_id
     AND task_record.id = task_ref.object_id
     AND task_record.deleted_at IS NULL
    WHERE scope.tenant_id = origin.tenant_id
      AND scope.board_id = origin.board_id
      AND scope.id = origin.board_scope_id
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
  );

INSERT INTO public.board_membership_origin (
  tenant_id,
  board_id,
  membership_id,
  origin_kind,
  effect,
  origin_key,
  board_scope_id,
  created_by
)
SELECT
  task_record.tenant_id,
  task_record.board_id,
  membership.id,
  'legacy_primary',
  'include',
  'legacy_primary',
  NULL,
  NULL
FROM public.task AS task_record
INNER JOIN public.object_ref AS ref
  ON ref.tenant_id = task_record.tenant_id
 AND ref.object_type = 'task'
 AND ref.object_id = task_record.id
 AND ref.deleted_at IS NULL
INNER JOIN public.board_membership AS membership
  ON membership.tenant_id = task_record.tenant_id
 AND membership.board_id = task_record.board_id
 AND membership.object_ref_id = ref.id
WHERE task_record.deleted_at IS NULL
  AND task_record.board_id IS NOT NULL
ON CONFLICT (tenant_id, membership_id, origin_key) DO NOTHING;

INSERT INTO public.board_membership_origin (
  tenant_id,
  board_id,
  membership_id,
  origin_kind,
  effect,
  origin_key,
  board_scope_id,
  created_by
)
SELECT
  scope.tenant_id,
  scope.board_id,
  membership.id,
  'scope',
  scope.mode,
  'scope:' || scope.id::text,
  scope.id,
  NULL
FROM public.board_scope AS scope
INNER JOIN public.object_ref AS scope_ref
 ON scope_ref.tenant_id = scope.tenant_id
 AND scope_ref.id = scope.scope_object_ref_id
 AND scope_ref.deleted_at IS NULL
 AND (
   (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
   OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
 )
INNER JOIN public.task AS task_record
  ON task_record.tenant_id = scope.tenant_id
 AND task_record.deleted_at IS NULL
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
INNER JOIN public.object_ref AS task_ref
  ON task_ref.tenant_id = task_record.tenant_id
 AND task_ref.object_type = 'task'
 AND task_ref.object_id = task_record.id
 AND task_ref.deleted_at IS NULL
INNER JOIN public.board_membership AS membership
  ON membership.tenant_id = scope.tenant_id
 AND membership.board_id = scope.board_id
 AND membership.object_ref_id = task_ref.id
ON CONFLICT (tenant_id, membership_id, origin_key) DO UPDATE
SET
  effect = EXCLUDED.effect,
  updated_at = NOW()
WHERE board_membership_origin.effect IS DISTINCT FROM EXCLUDED.effect;

SELECT public.board_membership_resolve_v1(membership.tenant_id, membership.id)
FROM public.board_membership AS membership
ORDER BY membership.tenant_id, membership.id;

INSERT INTO public.board_view (
  tenant_id,
  board_id,
  key,
  name,
  view_type,
  is_system
)
SELECT board.tenant_id, board.id, 'legacy-kanban', 'Kanban', 'kanban', TRUE
FROM public.task_board AS board
ON CONFLICT (tenant_id, board_id, key) DO NOTHING;

DO $brd2_membership_postcheck$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.task AS task_record
    INNER JOIN public.object_ref AS ref
      ON ref.tenant_id = task_record.tenant_id
     AND ref.object_type = 'task'
     AND ref.object_id = task_record.id
     AND ref.deleted_at IS NULL
    WHERE task_record.deleted_at IS NULL
      AND task_record.board_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.board_membership AS membership
        INNER JOIN public.board_membership_origin AS origin
          ON origin.tenant_id = membership.tenant_id
         AND origin.membership_id = membership.id
        WHERE membership.tenant_id = task_record.tenant_id
          AND membership.board_id = task_record.board_id
          AND membership.object_ref_id = ref.id
          AND origin.origin_kind = 'legacy_primary'
          AND origin.effect = 'include'
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: a live legacy placement lacks its legacy_primary origin'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.board_scope AS scope
    INNER JOIN public.object_ref AS scope_ref
      ON scope_ref.tenant_id = scope.tenant_id
     AND scope_ref.id = scope.scope_object_ref_id
     AND scope_ref.deleted_at IS NULL
     AND (
       (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
       OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
     )
    INNER JOIN public.task AS task_record
      ON task_record.tenant_id = scope.tenant_id
     AND task_record.deleted_at IS NULL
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
    INNER JOIN public.object_ref AS task_ref
      ON task_ref.tenant_id = task_record.tenant_id
     AND task_ref.object_type = 'task'
     AND task_ref.object_id = task_record.id
     AND task_ref.deleted_at IS NULL
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.board_membership AS membership
      INNER JOIN public.board_membership_origin AS origin
        ON origin.tenant_id = membership.tenant_id
       AND origin.board_id = membership.board_id
       AND origin.membership_id = membership.id
      WHERE membership.tenant_id = scope.tenant_id
        AND membership.board_id = scope.board_id
        AND membership.object_ref_id = task_ref.id
        AND origin.origin_kind = 'scope'
        AND origin.effect = scope.mode
        AND origin.origin_key = 'scope:' || scope.id::text
        AND origin.board_scope_id = scope.id
    )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: an applicable Board scope lacks its exact derived origin/effect'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.board_membership_origin AS origin
    INNER JOIN public.board_membership AS membership
      ON membership.tenant_id = origin.tenant_id
     AND membership.board_id = origin.board_id
     AND membership.id = origin.membership_id
    WHERE origin.origin_kind = 'legacy_primary'
      AND NOT EXISTS (
        SELECT 1
        FROM public.object_ref AS task_ref
        INNER JOIN public.task AS task_record
          ON task_record.tenant_id = task_ref.tenant_id
         AND task_record.id = task_ref.object_id
         AND task_record.deleted_at IS NULL
        WHERE task_ref.tenant_id = membership.tenant_id
          AND task_ref.id = membership.object_ref_id
          AND task_ref.object_type = 'task'
          AND task_ref.deleted_at IS NULL
          AND task_record.board_id = membership.board_id
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: a stale or forged legacy_primary origin remains'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.board_membership_origin AS origin
    INNER JOIN public.board_membership AS membership
      ON membership.tenant_id = origin.tenant_id
     AND membership.board_id = origin.board_id
     AND membership.id = origin.membership_id
    WHERE origin.origin_kind = 'scope'
      AND NOT EXISTS (
        SELECT 1
        FROM public.board_scope AS scope
        INNER JOIN public.object_ref AS scope_ref
          ON scope_ref.tenant_id = scope.tenant_id
         AND scope_ref.id = scope.scope_object_ref_id
         AND scope_ref.deleted_at IS NULL
         AND (
           (scope.scope_type = 'initiative' AND scope_ref.object_type = 'initiative')
           OR (scope.scope_type = 'goal' AND scope_ref.object_type = 'initiative_goal')
         )
        INNER JOIN public.object_ref AS task_ref
          ON task_ref.tenant_id = membership.tenant_id
         AND task_ref.id = membership.object_ref_id
         AND task_ref.object_type = 'task'
         AND task_ref.deleted_at IS NULL
        INNER JOIN public.task AS task_record
          ON task_record.tenant_id = task_ref.tenant_id
         AND task_record.id = task_ref.object_id
         AND task_record.deleted_at IS NULL
        WHERE scope.tenant_id = origin.tenant_id
          AND scope.board_id = origin.board_id
          AND scope.id = origin.board_scope_id
          AND scope.mode = origin.effect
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
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: a stale or forged scope origin/effect remains'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.board_membership AS membership
    LEFT JOIN LATERAL (
      SELECT origin.id, origin.origin_kind, origin.effect
      FROM public.board_membership_origin AS origin
      WHERE origin.tenant_id = membership.tenant_id
        AND origin.membership_id = membership.id
      ORDER BY
        CASE
          WHEN origin.origin_kind = 'pinned' AND origin.effect = 'include' THEN 600
          WHEN origin.origin_kind = 'legacy_primary' AND origin.effect = 'include' THEN 500
          WHEN origin.origin_kind = 'explicit' AND origin.effect = 'exclude' THEN 400
          WHEN origin.origin_kind = 'explicit' AND origin.effect = 'include' THEN 300
          WHEN origin.origin_kind = 'scope' AND origin.effect = 'exclude' THEN 200
          WHEN origin.origin_kind = 'scope' AND origin.effect = 'include' THEN 100
          ELSE 0
        END DESC,
        origin.origin_key ASC,
        origin.id ASC
      LIMIT 1
    ) AS winner ON TRUE
    WHERE (
      membership.is_active,
      membership.resolved_effect,
      membership.winning_origin_kind,
      membership.winning_origin_id
    ) IS DISTINCT FROM (
      COALESCE(winner.effect, 'none') = 'include',
      COALESCE(winner.effect, 'none'),
      winner.origin_kind,
      winner.id
    )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: a membership does not match canonical origin resolution'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.task_board AS board
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.board_view AS view_record
      WHERE view_record.tenant_id = board.tenant_id
        AND view_record.board_id = board.id
        AND view_record.key = 'legacy-kanban'
        AND view_record.view_type = 'kanban'
        AND view_record.is_system
    )
  ) THEN
    RAISE EXCEPTION
      'BRD2 membership backfill failed: a Board lacks its system legacy-kanban view'
      USING ERRCODE = '23514';
  END IF;
END
$brd2_membership_postcheck$;

-- Flush the deferred winner-origin FK after resolution and before ALTER TABLE;
-- PostgreSQL correctly refuses table DDL while deferred trigger events remain.
SET CONSTRAINTS board_membership_winner_origin_fkey IMMEDIATE;

-- Apply tenant policies only after the administrative backfill. FORCE RLS can
-- subject a non-BYPASSRLS table owner to policies, so this ordering keeps the
-- migration deploy-role safe without weakening runtime isolation.
ALTER TABLE public.board_membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_origin ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_membership_origin FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_view FORCE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_item_position ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_view_item_position FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.board_membership FROM PUBLIC;
REVOKE ALL ON TABLE public.board_membership_origin FROM PUBLIC;
REVOKE ALL ON TABLE public.board_view FROM PUBLIC;
REVOKE ALL ON TABLE public.board_view_item_position FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership_origin TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_view TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_view_item_position TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership;
CREATE POLICY sara_app_tenant_isolation ON public.board_membership
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership_origin;
CREATE POLICY sara_app_tenant_isolation ON public.board_membership_origin
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_view;
CREATE POLICY sara_app_tenant_isolation ON public.board_view
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_view_item_position;
CREATE POLICY sara_app_tenant_isolation ON public.board_view_item_position
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.board_scope ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_scope FORCE ROW LEVEL SECURITY;

COMMENT ON TABLE public.board_membership IS
  'Durable tenant-qualified Task presence on a Board; active state is resolved from simultaneous origins.';
COMMENT ON TABLE public.board_membership_origin IS
  'Independent legacy-primary, explicit, and scope reasons supporting or excluding a Board membership.';
COMMENT ON TABLE public.board_view IS
  'BRD2 minimal system Board view identity; rich persisted view configuration belongs to BRD5.';
COMMENT ON TABLE public.board_view_item_position IS
  'View- and group-scoped manual membership position; rows exist only after an explicit position write.';
`

export const rollbackSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

DO $brd2_membership_down_guard$
BEGIN
  -- Lock every representability source before inspecting it, then retain the
  -- locks through trigger removal/table drops. This closes the guard/drop
  -- TOCTOU window; lock_timeout makes contested rollback fail closed.
  IF to_regclass('public.task_board') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.task_board IN SHARE MODE';
  END IF;
  IF to_regclass('public.board_scope') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.board_scope IN SHARE MODE';
  END IF;
  IF to_regclass('public.board_membership') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.board_membership IN SHARE MODE';
  END IF;
  IF to_regclass('public.board_membership_origin') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.board_membership_origin IN SHARE MODE';
  END IF;
  IF to_regclass('public.board_view') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.board_view IN SHARE MODE';
  END IF;
  IF to_regclass('public.board_view_item_position') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.board_view_item_position IN SHARE MODE';
  END IF;

  -- Guard queries must see every tenant even when rollback is executed by the
  -- non-BYPASSRLS table owner. These catalog changes are transactional: a
  -- refused down restores FORCE RLS automatically; a successful down drops the
  -- tables before commit.
  IF to_regclass('public.board_scope') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.board_scope NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.board_scope DISABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.board_membership') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.board_membership NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.board_membership DISABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.board_membership_origin') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.board_membership_origin NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.board_membership_origin DISABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.board_view') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.board_view NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.board_view DISABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.board_view_item_position') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.board_view_item_position NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.board_view_item_position DISABLE ROW LEVEL SECURITY';
  END IF;

  IF to_regclass('public.board_membership_origin') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.board_membership_origin
      WHERE origin_kind = 'explicit'
    ) THEN
      RAISE EXCEPTION
        'BRD2 membership down refused: explicit membership data is not representable by task.board_id'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF to_regclass('public.board_view_item_position') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.board_view_item_position) THEN
      RAISE EXCEPTION
        'BRD2 membership down refused: persisted position data is not representable by legacy ordering'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF to_regclass('public.board_scope') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.board_scope WHERE mode = 'exclude') THEN
      RAISE EXCEPTION
        'BRD2 membership down refused: exclude Board scopes are not representable by BRD1'
        USING ERRCODE = '55000';
    END IF;
  END IF;
END
$brd2_membership_down_guard$;

DO $brd2_membership_down_privileges$
BEGIN
  IF to_regclass('public.board_view_item_position') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_view_item_position';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_view_item_position FROM sara_app';
  END IF;
  IF to_regclass('public.board_view') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_view';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_view FROM sara_app';
  END IF;
  IF to_regclass('public.task_board') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS task_board_ensure_legacy_kanban_view ON public.task_board';
  END IF;
  IF to_regclass('public.board_membership_origin') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership_origin';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership_origin FROM sara_app';
  END IF;
  IF to_regclass('public.board_membership') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_membership';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_membership FROM sara_app';
    EXECUTE 'ALTER TABLE public.board_membership DROP CONSTRAINT IF EXISTS board_membership_winner_origin_fkey';
  END IF;
END
$brd2_membership_down_privileges$;

DROP TABLE IF EXISTS public.board_view_item_position;
DROP TABLE IF EXISTS public.board_membership_origin;
DROP TABLE IF EXISTS public.board_membership;
DROP TABLE IF EXISTS public.board_view;

DO $brd2_membership_down_scope_mode$
BEGIN
  IF to_regclass('public.board_scope') IS NOT NULL THEN
    ALTER TABLE public.board_scope
      DROP CONSTRAINT IF EXISTS board_scope_mode_check;
    ALTER TABLE public.board_scope
      ADD CONSTRAINT board_scope_mode_check CHECK (mode = 'include');
    ALTER TABLE public.board_scope ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.board_scope FORCE ROW LEVEL SECURITY;
  END IF;
END
$brd2_membership_down_scope_mode$;

DROP FUNCTION IF EXISTS public.board_membership_origin_resolve_v1();
DROP FUNCTION IF EXISTS public.board_membership_resolve_v1(UUID, UUID);
DROP FUNCTION IF EXISTS public.board_membership_touch_updated_at_v1();
DROP FUNCTION IF EXISTS public.board_identity_keys_immutable_v1();
DROP FUNCTION IF EXISTS public.board_view_ensure_legacy_kanban_v1();
DROP FUNCTION IF EXISTS public.board_view_item_position_validate_v1();
DROP FUNCTION IF EXISTS public.board_membership_origin_validate_v1();
DROP FUNCTION IF EXISTS public.board_membership_validate_object_ref_v1();
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.executeQuery(CompiledQuery.raw(migrationSql))
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.executeQuery(CompiledQuery.raw(rollbackSql))
  })
}
