/**
 * Unified Ver.E tools v1.
 *
 * Persists the exact tool scope exposed to each agent run and deprecates
 * historical task-tool catalog aliases now mirrored by canonical Ver.E keys.
 */

export const up = `
ALTER TABLE agent_session_run
  ADD COLUMN IF NOT EXISTS tool_scope_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'agent_session_run_tool_scope_snapshot_object'
      AND conrelid = 'agent_session_run'::regclass
  ) THEN
    ALTER TABLE agent_session_run
      ADD CONSTRAINT agent_session_run_tool_scope_snapshot_object
      CHECK (jsonb_typeof(tool_scope_snapshot_json) = 'object')
      NOT VALID;
  END IF;
END $$;

COMMENT ON COLUMN agent_session_run.tool_scope_snapshot_json IS
  'Exact tool definitions/scope snapshot exposed to the model for this run. Used for historical Runtime UI diagnostics.';

UPDATE tool_catalog
SET status = 'deprecated',
    requires = COALESCE(requires, '{}'::jsonb) || jsonb_build_object(
      'deprecated_by', 'version_e_code_registry',
      'canonical_alias_required', true
    ),
    updated_at = NOW()
WHERE tool_key IN (
  'tasks_create',
  'tasks.create',
  'tasks_move_status',
  'task.move_status',
  'tasks.move_status',
  'tasks.subtask.create',
  'tasks.subtask.assign',
  'tasks.subtask.set_due_date',
  'tasks.subtask.start',
  'tasks.subtask.block',
  'tasks.subtask.reopen',
  'tasks.subtask.complete',
  'tasks.comment.create',
  'tasks.comment.reply',
  'tasks.result.create',
  'tasks.result.update',
  'tasks.result.finalize'
);
`

export const down = `
ALTER TABLE agent_session_run
  DROP CONSTRAINT IF EXISTS agent_session_run_tool_scope_snapshot_object;

ALTER TABLE agent_session_run
  DROP COLUMN IF EXISTS tool_scope_snapshot_json;
`
