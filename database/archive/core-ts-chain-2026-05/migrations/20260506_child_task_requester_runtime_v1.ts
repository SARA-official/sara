/**
 * Child task requester/runtime repair v1.
 *
 * AI-created child tasks inherit parent requester context at runtime. Existing
 * queued failures need their trigger dispatch marker cleared so the heartbeat
 * can enqueue them again after the runtime fallback fix is deployed.
 */

export const up = `
UPDATE ai_employee_task_trigger AS trigger
SET last_dispatched_at = NULL,
    last_dispatch_reason = 'reset:child_task_requester_runtime_repair',
    updated_at = NOW()
FROM task AS child
WHERE trigger.task_id = child.id
  AND trigger.tenant_id = child.tenant_id
  AND child.parent_task_id IS NOT NULL
  AND child.deleted_at IS NULL
  AND trigger.last_dispatched_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM agent_session AS session
    WHERE session.tenant_id = trigger.tenant_id
      AND session.source_entity_type = 'task'
      AND session.source_entity_id = trigger.task_id
      AND session.agent_id = trigger.agent_id
      AND session.agent_loop_version = trigger.agent_loop_version
  );
`

export const down = `
-- Data repair only; no reversible schema change.
`
