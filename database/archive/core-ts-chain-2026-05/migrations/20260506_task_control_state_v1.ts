/**
 * Task control state v1.
 *
 * Adds pause/stop control state separate from workflow status. Workflow status
 * keeps Kanban column placement; control_state gates runtime execution.
 */

export const up = `
ALTER TABLE task
  ADD COLUMN IF NOT EXISTS control_state TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ NULL;

ALTER TABLE task
  DROP CONSTRAINT IF EXISTS task_control_state_check;

ALTER TABLE task
  ADD CONSTRAINT task_control_state_check
  CHECK (control_state IN ('active', 'paused', 'stopped'));

ALTER TABLE task_subtask
  ADD COLUMN IF NOT EXISTS control_state TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ NULL;

ALTER TABLE task_subtask
  DROP CONSTRAINT IF EXISTS task_subtask_control_state_check;

ALTER TABLE task_subtask
  ADD CONSTRAINT task_subtask_control_state_check
  CHECK (control_state IN ('active', 'paused', 'stopped'));

CREATE INDEX IF NOT EXISTS idx_task_tenant_control_state
  ON task(tenant_id, control_state, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_task_subtask_tenant_control_state
  ON task_subtask(tenant_id, control_state, updated_at DESC);

COMMENT ON COLUMN task.control_state IS 'Runtime control state. Does not affect Kanban workflow status.';
COMMENT ON COLUMN task_subtask.control_state IS 'Runtime control state inherited from parent task tree pause/stop actions.';
`

export const down = `
DROP INDEX IF EXISTS idx_task_subtask_tenant_control_state;
DROP INDEX IF EXISTS idx_task_tenant_control_state;

ALTER TABLE task_subtask DROP CONSTRAINT IF EXISTS task_subtask_control_state_check;
ALTER TABLE task_subtask
  DROP COLUMN IF EXISTS stopped_at,
  DROP COLUMN IF EXISTS paused_at,
  DROP COLUMN IF EXISTS control_state;

ALTER TABLE task DROP CONSTRAINT IF EXISTS task_control_state_check;
ALTER TABLE task
  DROP COLUMN IF EXISTS stopped_at,
  DROP COLUMN IF EXISTS paused_at,
  DROP COLUMN IF EXISTS control_state;
`
