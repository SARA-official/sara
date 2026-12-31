/**
 * Task subtasks checklist-only v1.
 *
 * Removes AI-Employee assignment from checklist subtasks. Delegated AI work is
 * represented by normal child tasks via task.parent_task_id.
 */

export const up = `
ALTER TABLE task_subtask
  DROP COLUMN IF EXISTS assigned_agent_id;

UPDATE taskslab_policy
SET
  action_rules_json = action_rules_json - 'may_delegate_subtasks_to_ai',
  updated_at = NOW()
WHERE action_rules_json ? 'may_delegate_subtasks_to_ai';

UPDATE taskslab_policy_version
SET snapshot_json = jsonb_set(
  snapshot_json,
  '{action_rules_json}',
  (snapshot_json->'action_rules_json') - 'may_delegate_subtasks_to_ai',
  false
)
WHERE snapshot_json ? 'action_rules_json'
  AND (snapshot_json->'action_rules_json') ? 'may_delegate_subtasks_to_ai';
`

export const down = `
ALTER TABLE task_subtask
  ADD COLUMN IF NOT EXISTS assigned_agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL;
`
