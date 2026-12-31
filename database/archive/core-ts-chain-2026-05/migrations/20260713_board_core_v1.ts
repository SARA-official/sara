/**
 * Migration: Board core v1.
 *
 * Keeps `task_board` as the only physical Board row store and adds the
 * tenant-scoped Board Scope relation around it. BRD1 accepts Initiative and
 * Goal include scopes only. Existing legacy owner fields remain the
 * rollback-authoritative compatibility projection through BRD13.
 *
 * This migration intentionally does not add or rewrite `task_board`/`task`
 * columns, create memberships, or repair object references. A legacy owned
 * Board without its canonical active object reference fails preflight so the
 * source registration can be repaired deliberately before retrying.
 */

import { CompiledQuery, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- These tenant-qualified identities are shared prerequisites for composite
-- foreign keys. Both indexes may already exist from earlier foundations and
-- therefore are deliberately retained by rollback.
CREATE UNIQUE INDEX IF NOT EXISTS uq_task_board_id_tenant
  ON public.task_board (id, tenant_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_object_ref_tenant_id_id_unique
  ON public.object_ref (tenant_id, id);

DO $board_scope_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.task_board AS board
    WHERE board.owner_type IN ('initiative', 'goal')
      AND NOT EXISTS (
        SELECT 1
        FROM public.object_ref AS ref
        WHERE ref.tenant_id = board.tenant_id
          AND ref.object_id = CASE
            WHEN board.owner_type = 'initiative' THEN board.initiative_id
            ELSE board.goal_id
          END
          AND ref.object_type = CASE
            WHEN board.owner_type = 'initiative' THEN 'initiative'
            ELSE 'initiative_goal'
          END
          AND ref.deleted_at IS NULL
      )
  ) THEN
    RAISE EXCEPTION
      'Board scope preflight failed: a legacy Board owner lacks its active canonical object_ref'
      USING ERRCODE = '23514';
  END IF;
END
$board_scope_preflight$;

CREATE TABLE IF NOT EXISTS public.board_scope (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  board_id UUID NOT NULL,
  scope_type TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'include',
  scope_object_ref_id UUID NOT NULL,
  include_descendants BOOLEAN NOT NULL DEFAULT FALSE,
  is_default_creation_context BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_scope_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT board_scope_identity_unique UNIQUE (
    tenant_id,
    board_id,
    scope_type,
    scope_object_ref_id
  ),
  CONSTRAINT board_scope_board_tenant_fkey
    FOREIGN KEY (board_id, tenant_id)
    REFERENCES public.task_board(id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT board_scope_object_ref_tenant_fkey
    FOREIGN KEY (tenant_id, scope_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id),
  CONSTRAINT board_scope_type_check CHECK (scope_type IN ('initiative', 'goal')),
  CONSTRAINT board_scope_mode_check CHECK (mode = 'include'),
  CONSTRAINT board_scope_default_include_check CHECK (
    NOT is_default_creation_context OR mode = 'include'
  ),
  CONSTRAINT board_scope_sort_order_check CHECK (sort_order >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_board_scope_one_default
  ON public.board_scope (tenant_id, board_id)
  WHERE is_default_creation_context = TRUE;

CREATE INDEX IF NOT EXISTS idx_board_scope_board_order
  ON public.board_scope (tenant_id, board_id, sort_order, id);

CREATE INDEX IF NOT EXISTS idx_board_scope_object_boards
  ON public.board_scope (tenant_id, scope_object_ref_id, board_id);

CREATE OR REPLACE FUNCTION public.board_scope_validate_object_type_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $board_scope_validate$
DECLARE
  referenced_object_type TEXT;
  expected_object_type TEXT;
BEGIN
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
$board_scope_validate$;

CREATE OR REPLACE FUNCTION public.board_scope_touch_updated_at_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $board_scope_touch$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$board_scope_touch$;

REVOKE ALL ON FUNCTION public.board_scope_validate_object_type_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.board_scope_touch_updated_at_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.board_scope_validate_object_type_v1() TO sara_app;
GRANT EXECUTE ON FUNCTION public.board_scope_touch_updated_at_v1() TO sara_app;

DROP TRIGGER IF EXISTS board_scope_validate_object_type ON public.board_scope;
CREATE TRIGGER board_scope_validate_object_type
BEFORE INSERT OR UPDATE OF tenant_id, scope_type, scope_object_ref_id
ON public.board_scope
FOR EACH ROW
EXECUTE FUNCTION public.board_scope_validate_object_type_v1();

DROP TRIGGER IF EXISTS board_scope_set_updated_at ON public.board_scope;
CREATE TRIGGER board_scope_set_updated_at
BEFORE UPDATE ON public.board_scope
FOR EACH ROW
EXECUTE FUNCTION public.board_scope_touch_updated_at_v1();

-- Backfill only the legacy default creation context. Unowned Boards have no
-- default row, and additional inclusion scopes are created through the service.
INSERT INTO public.board_scope (
  tenant_id,
  board_id,
  scope_type,
  mode,
  scope_object_ref_id,
  include_descendants,
  is_default_creation_context,
  sort_order
)
SELECT
  board.tenant_id,
  board.id,
  board.owner_type,
  'include',
  ref.id,
  FALSE,
  TRUE,
  0
FROM public.task_board AS board
INNER JOIN public.object_ref AS ref
  ON ref.tenant_id = board.tenant_id
 AND ref.object_id = CASE
   WHEN board.owner_type = 'initiative' THEN board.initiative_id
   ELSE board.goal_id
 END
 AND ref.object_type = CASE
   WHEN board.owner_type = 'initiative' THEN 'initiative'
   ELSE 'initiative_goal'
 END
 AND ref.deleted_at IS NULL
WHERE board.owner_type IN ('initiative', 'goal')
ON CONFLICT (tenant_id, board_id, scope_type, scope_object_ref_id) DO NOTHING;

ALTER TABLE public.board_scope ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_scope FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.board_scope FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_scope TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_scope;
CREATE POLICY sara_app_tenant_isolation ON public.board_scope
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

COMMENT ON TABLE public.board_scope IS
  'Tenant-scoped Board inclusion and default-creation contexts; BRD1 accepts Initiative and Goal includes only.';
COMMENT ON COLUMN public.board_scope.scope_object_ref_id IS
  'Canonical tenant-qualified object_ref for the Initiative or Initiative Goal scope target.';
COMMENT ON COLUMN public.board_scope.is_default_creation_context IS
  'At most one row per Board projects to rollback-authoritative legacy owner fields.';
`

export const rollbackSql = `
DO $board_scope_rollback$
BEGIN
  IF to_regclass('public.board_scope') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.board_scope';
    EXECUTE 'REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.board_scope FROM sara_app';
    EXECUTE 'DROP TRIGGER IF EXISTS board_scope_set_updated_at ON public.board_scope';
    EXECUTE 'DROP TRIGGER IF EXISTS board_scope_validate_object_type ON public.board_scope';
  END IF;

  IF to_regprocedure('public.board_scope_touch_updated_at_v1()') IS NOT NULL THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.board_scope_touch_updated_at_v1() FROM sara_app';
  END IF;

  IF to_regprocedure('public.board_scope_validate_object_type_v1()') IS NOT NULL THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.board_scope_validate_object_type_v1() FROM sara_app';
  END IF;
END
$board_scope_rollback$;

DROP INDEX IF EXISTS public.idx_board_scope_object_boards;
DROP INDEX IF EXISTS public.idx_board_scope_board_order;
DROP INDEX IF EXISTS public.idx_board_scope_one_default;
DROP TABLE IF EXISTS public.board_scope;

DROP FUNCTION IF EXISTS public.board_scope_touch_updated_at_v1();
DROP FUNCTION IF EXISTS public.board_scope_validate_object_type_v1();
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
