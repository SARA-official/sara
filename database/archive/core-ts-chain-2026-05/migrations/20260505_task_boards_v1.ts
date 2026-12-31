/**
 * Task boards v1.
 *
 * Adds unlimited tenant-scoped task boards and nullable board membership for
 * tasks. Existing tasks intentionally remain without a board.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_goal_id_tenant
  ON initiative_goal (id, tenant_id);

CREATE TABLE IF NOT EXISTS task_board (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  owner_type TEXT NOT NULL DEFAULT 'none',
  initiative_id UUID NULL,
  goal_id UUID NULL,
  hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT task_board_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT task_board_owner_type_check CHECK (owner_type IN ('none', 'initiative', 'goal')),
  CONSTRAINT task_board_owner_shape_check CHECK (
    (owner_type = 'none' AND initiative_id IS NULL AND goal_id IS NULL)
    OR (owner_type = 'initiative' AND initiative_id IS NOT NULL AND goal_id IS NULL)
    OR (owner_type = 'goal' AND initiative_id IS NOT NULL AND goal_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_task_board_id_tenant
  ON task_board (id, tenant_id);
CREATE INDEX IF NOT EXISTS idx_task_board_tenant_archived
  ON task_board (tenant_id, archived_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_board_tenant_owner
  ON task_board (tenant_id, owner_type, initiative_id, goal_id)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_board_hat
  ON task_board (tenant_id, hat_id)
  WHERE hat_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_task_board_initiative_tenant'
      AND conrelid = 'task_board'::regclass
  ) THEN
    ALTER TABLE task_board
      ADD CONSTRAINT fk_task_board_initiative_tenant
      FOREIGN KEY (initiative_id, tenant_id)
      REFERENCES initiative(id, tenant_id)
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_task_board_goal_tenant'
      AND conrelid = 'task_board'::regclass
  ) THEN
    ALTER TABLE task_board
      ADD CONSTRAINT fk_task_board_goal_tenant
      FOREIGN KEY (goal_id, tenant_id)
      REFERENCES initiative_goal(id, tenant_id)
      NOT VALID;
  END IF;
END $$;

ALTER TABLE task
  ADD COLUMN IF NOT EXISTS board_id UUID NULL,
  ADD COLUMN IF NOT EXISTS goal_id UUID NULL;

CREATE INDEX IF NOT EXISTS idx_task_board
  ON task(board_id)
  WHERE board_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_goal
  ON task(goal_id)
  WHERE goal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_tenant_board_status
  ON task(tenant_id, board_id, status, updated_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_tenant_without_board_status
  ON task(tenant_id, status, updated_at DESC)
  WHERE board_id IS NULL AND deleted_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_task_board_tenant'
      AND conrelid = 'task'::regclass
  ) THEN
    ALTER TABLE task
      ADD CONSTRAINT fk_task_board_tenant
      FOREIGN KEY (board_id, tenant_id)
      REFERENCES task_board(id, tenant_id)
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_task_goal_tenant'
      AND conrelid = 'task'::regclass
  ) THEN
    ALTER TABLE task
      ADD CONSTRAINT fk_task_goal_tenant
      FOREIGN KEY (goal_id, tenant_id)
      REFERENCES initiative_goal(id, tenant_id)
      NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION sync_task_board_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_board_updated_at ON task_board;
CREATE TRIGGER trg_task_board_updated_at
BEFORE UPDATE ON task_board
FOR EACH ROW
EXECUTE FUNCTION sync_task_board_updated_at();

ALTER TABLE task_board ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  has_auth_jwt BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth'
      AND p.proname = 'jwt'
  ) INTO has_auth_jwt;

  IF has_auth_jwt THEN
    DROP POLICY IF EXISTS task_board_tenant_rls ON task_board;
    CREATE POLICY task_board_tenant_rls ON task_board
    FOR ALL
    USING (
      tenant_id::text = COALESCE(
        auth.jwt()->'app_metadata'->>'tenant_id',
        auth.jwt()->'user_metadata'->>'tenant_id'
      )
    )
    WITH CHECK (
      tenant_id::text = COALESCE(
        auth.jwt()->'app_metadata'->>'tenant_id',
        auth.jwt()->'user_metadata'->>'tenant_id'
      )
    );
  END IF;
END $$;

COMMENT ON TABLE task_board IS 'Tenant-scoped task board. A board can be unconnected, initiative-owned, or goal-owned.';
COMMENT ON COLUMN task.board_id IS 'Nullable canonical task board membership.';
COMMENT ON COLUMN task.goal_id IS 'Derived initiative goal context when task board owner_type is goal.';
`

export const down = `
DROP POLICY IF EXISTS task_board_tenant_rls ON task_board;
DROP TRIGGER IF EXISTS trg_task_board_updated_at ON task_board;
DROP FUNCTION IF EXISTS sync_task_board_updated_at();

ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_goal_tenant;
ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_board_tenant;
DROP INDEX IF EXISTS idx_task_tenant_without_board_status;
DROP INDEX IF EXISTS idx_task_tenant_board_status;
DROP INDEX IF EXISTS idx_task_goal;
DROP INDEX IF EXISTS idx_task_board;
ALTER TABLE task
  DROP COLUMN IF EXISTS goal_id,
  DROP COLUMN IF EXISTS board_id;

ALTER TABLE task_board DROP CONSTRAINT IF EXISTS fk_task_board_goal_tenant;
ALTER TABLE task_board DROP CONSTRAINT IF EXISTS fk_task_board_initiative_tenant;
DROP INDEX IF EXISTS idx_task_board_hat;
DROP INDEX IF EXISTS idx_task_board_tenant_owner;
DROP INDEX IF EXISTS idx_task_board_tenant_archived;
DROP INDEX IF EXISTS uq_task_board_id_tenant;
DROP TABLE IF EXISTS task_board;
DROP INDEX IF EXISTS uq_initiative_goal_id_tenant;
`
